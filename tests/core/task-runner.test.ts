import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_POLL_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TASK_TIMEOUT_MS,
  ErrorCode,
  ProviderChain,
  ProviderError,
  defaultSleep,
  runTask,
  type ProviderTask,
  type ProviderTaskQueryResult,
  type TaskRunnerSource,
} from '../../src/index';
import { createMockProvider } from '../../src/testing/index';
import { createCredentials, createTestCatalog, imageTask, videoTask } from '../helpers';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const baseTask: ProviderTask = videoTask({
  input: { prompt: 'night scene', duration: 5, resolution: '720p' },
});

describe('runTask: synchronous outcomes', () => {
  it('returns SUCCEEDED for synchronous providers without polling', async () => {
    const provider = createMockProvider({
      name: 'sync',
      processResults: [{ output: { images: [{ url: 'https://cdn/sync.png' }] } }],
    });
    const phases: string[] = [];
    const result = await runTask(provider, imageTask({ model: 'm' }), {
      onUpdate: (update) => phases.push(update.phase),
    });
    expect(result).toMatchObject({
      status: 'SUCCEEDED',
      pollCount: 0,
      output: { images: [{ url: 'https://cdn/sync.png' }] },
    });
    expect(phases).toEqual(['succeeded']);
  });

  it('returns FAILED when submit returns an error', async () => {
    const provider = createMockProvider({
      name: 'failing',
      processResults: [
        { error: { code: ErrorCode.CONTENT_REJECTED, message: 'blocked', recoverability: 'terminal' } },
      ],
    });
    const updates: string[] = [];
    const result = await runTask(provider, imageTask({ model: 'm' }), {
      onUpdate: (update) => updates.push(update.phase),
    });
    expect(result.status).toBe('FAILED');
    expect(result.error?.code).toBe(ErrorCode.CONTENT_REJECTED);
    expect(updates).toEqual(['failed']);
  });

  it('converts thrown submit errors into FAILED results and passes the abort signal', async () => {
    let receivedSignal: AbortSignal | undefined;
    const source: TaskRunnerSource = {
      process: async (_task, options) => {
        receivedSignal = options?.signal;
        throw new Error('submit exploded');
      },
    };
    const result = await runTask(source, imageTask({ model: 'm' }));
    expect(result.status).toBe('FAILED');
    expect(result.error).toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
  });

  it('returns CANCELED immediately when the signal is already aborted', async () => {
    const provider = createMockProvider({ name: 'sync' });
    const controller = new AbortController();
    controller.abort();
    const phases: string[] = [];
    const result = await runTask(provider, imageTask({ model: 'm' }), {
      signal: controller.signal,
      onUpdate: (update) => phases.push(update.phase),
    });
    expect(result.status).toBe('CANCELED');
    expect(result.error?.code).toBe(ErrorCode.CANCELLED);
    expect(provider.calls.process).toHaveLength(0);
    expect(phases).toEqual(['canceled']);
  });
});

describe('runTask: polling and backoff', () => {
  it('polls with exponential backoff up to maxPollIntervalMs and returns the final output', async () => {
    const provider = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-1' }],
      statusSequence: [
        { status: 'PENDING' },
        { status: 'RUNNING' },
        { status: 'RUNNING' },
        {
          status: 'SUCCEEDED',
          output: { video: { url: 'https://cdn/out.mp4', duration: 5, size: '720p' } },
        },
      ],
    });
    const delays: number[] = [];
    const phases: string[] = [];
    const statuses: string[] = [];
    const result = await runTask(provider, baseTask, {
      pollIntervalMs: 10,
      maxPollIntervalMs: 25,
      sleep: async (ms) => {
        delays.push(ms);
      },
      onUpdate: (update) => {
        phases.push(update.phase);
        if (update.status) statuses.push(update.status);
      },
    });

    expect(result.status).toBe('SUCCEEDED');
    expect(result.pollCount).toBe(4);
    expect(result.output?.video?.url).toBe('https://cdn/out.mp4');
    expect(provider.calls.queryStatus.map((call) => call.providerTaskId)).toEqual([
      'remote-1',
      'remote-1',
      'remote-1',
      'remote-1',
    ]);
    expect(delays).toEqual([10, 20, 25]);
    expect(phases).toEqual(['accepted', 'polling', 'polling', 'polling', 'polling', 'succeeded']);
    expect(statuses).toEqual(['PENDING', 'PENDING', 'RUNNING', 'RUNNING', 'SUCCEEDED', 'SUCCEEDED']);
  });

  it('uses defaults when poll options are missing or invalid', async () => {
    const provider = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-1' }],
      statusSequence: [{ status: 'SUCCEEDED', output: {} }],
    });
    const delays: number[] = [];
    await runTask(provider, baseTask, {
      pollIntervalMs: -5,
      maxPollIntervalMs: Number.NaN,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    // No sleep happens when the first poll succeeds; constants are exported for callers.
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(1000);
    expect(DEFAULT_MAX_POLL_INTERVAL_MS).toBe(15000);
    expect(DEFAULT_TASK_TIMEOUT_MS).toBe(600000);
    expect(delays).toEqual([]);

    const secondProvider = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-2' }],
      statusSequence: [{ status: 'RUNNING' }, { status: 'SUCCEEDED', output: {} }],
    });
    await runTask(secondProvider, baseTask, {
      pollIntervalMs: -5,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(delays).toEqual([1000]);
  });

  it('returns FAILED when a poll reports FAILED and CANCELED when it reports CANCELED', async () => {
    const failed = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-fail' }],
      statusSequence: [
        {
          status: 'FAILED',
          error: { code: ErrorCode.CONTENT_REJECTED, message: 'blocked', recoverability: 'terminal' },
        },
      ],
    });
    const failedResult = await runTask(failed, baseTask);
    expect(failedResult.status).toBe('FAILED');
    expect(failedResult.error?.code).toBe(ErrorCode.CONTENT_REJECTED);

    const failedWithoutError = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-fail-2' }],
      statusSequence: [{ status: 'FAILED' }],
    });
    const fallbackError = await runTask(failedWithoutError, baseTask);
    expect(fallbackError.error?.code).toBe(ErrorCode.PROVIDER_ERROR);

    const canceled = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-cancel' }],
      statusSequence: [{ status: 'CANCELED' }],
    });
    const canceledResult = await runTask(canceled, baseTask);
    expect(canceledResult.status).toBe('CANCELED');
    expect(canceledResult.error?.code).toBe(ErrorCode.CANCELLED);

    const canceledWithoutError = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-cancel-2' }],
      statusSequence: [{ status: 'CANCELED' }],
    });
    expect((await runTask(canceledWithoutError, baseTask)).error?.code).toBe(ErrorCode.CANCELLED);
  });

  it('keeps polling after recoverable query errors and fails on terminal query errors', async () => {
    let calls = 0;
    const terminalPlain: TaskRunnerSource = {
      process: async () => ({ providerTaskId: 'remote-flaky' }),
      queryStatus: async () => {
        calls += 1;
        throw new Error('gateway temporarily unavailable');
      },
    };
    const failedPlain = await runTask(terminalPlain, baseTask, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
    });
    expect(failedPlain.status).toBe('FAILED');
    expect(failedPlain.error?.code).toBe(ErrorCode.PROVIDER_ERROR);
    expect(calls).toBe(1);

    let recoverableCalls = 0;
    // A thrown ProviderError with recoverable=true is retried by the runner.
    const recoverable = await runTask(
      {
        process: async () => ({ providerTaskId: 'remote-recoverable-2' }),
        queryStatus: async (): Promise<ProviderTaskQueryResult> => {
          recoverableCalls += 1;
          if (recoverableCalls === 1) {
            throw new ProviderError(ErrorCode.QUOTA_EXCEEDED, 'slow down');
          }
          return { status: 'SUCCEEDED', output: {} };
        },
      },
      baseTask,
      { pollIntervalMs: 1, sleep: async () => undefined },
    );
    expect(recoverable.status).toBe('SUCCEEDED');
    expect(recoverableCalls).toBe(2);

    const terminalSource: TaskRunnerSource = {
      process: async () => ({ providerTaskId: 'remote-terminal' }),
      queryStatus: async () => {
        throw Object.assign(new Error('bad request'), { recoverability: 'terminal' });
      },
    };
    const terminal = await runTask(terminalSource, baseTask);
    expect(terminal.status).toBe('FAILED');
    expect(terminal.error?.code).toBe(ErrorCode.PROVIDER_ERROR);
  });

  it('fails when the provider accepts a task but has no queryStatus', async () => {
    const source: TaskRunnerSource = {
      process: async () => ({ providerTaskId: 'remote-no-query' }),
    };
    const result = await runTask(source, baseTask);
    expect(result.status).toBe('FAILED');
    expect(result.error?.code).toBe(ErrorCode.UNSUPPORTED_OPERATION);
  });

  it('swallows observer errors and supports explicit query/cancel overrides', async () => {
    const queried: string[] = [];
    const source: TaskRunnerSource = {
      process: async () => ({ providerTaskId: 'remote-override' }),
      queryStatus: async () => ({ status: 'RUNNING' }),
      cancel: async () => true,
    };
    const result = await runTask(source, baseTask, {
      onUpdate: () => {
        throw new Error('observer failed');
      },
      queryStatus: async (id) => {
        queried.push(id);
        return { status: 'SUCCEEDED', output: {} };
      },
    });
    expect(result.status).toBe('SUCCEEDED');
    expect(queried).toEqual(['remote-override']);
  });
});

describe('runTask: cancellation and timeout', () => {
  it('cancels remote work when the caller aborts during polling', async () => {
    const controller = new AbortController();
    const provider = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-cancel-me' }],
      statusSequence: [{ status: 'RUNNING' }],
      cancelResult: true,
    });
    const result = await runTask(
      { ...provider, queryStatus: provider.queryStatus?.bind(provider), cancel: provider.cancel?.bind(provider) },
      baseTask,
      {
        pollIntervalMs: 60,
        signal: controller.signal,
        onUpdate: (update) => {
          if (update.phase === 'polling' && update.status === 'RUNNING') {
            controller.abort();
          }
        },
      },
    );
    expect(result.status).toBe('CANCELED');
    expect(result.error?.code).toBe(ErrorCode.CANCELLED);
    expect(provider.calls.cancel).toHaveLength(1);
    expect(provider.calls.cancel[0]?.providerTaskId).toBe('remote-cancel-me');
  });

  it('returns CANCELED when aborted while sleeping between polls', async () => {
    const controller = new AbortController();
    const provider = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-sleep' }],
      statusSequence: [{ status: 'RUNNING' }, { status: 'SUCCEEDED', output: {} }],
      cancelResult: false,
    });
    const result = await runTask(provider, baseTask, {
      pollIntervalMs: 100,
      signal: controller.signal,
      sleep: async (_ms, signal) => {
        controller.abort();
        await defaultSleep(1000, signal);
      },
    });
    expect(result.status).toBe('CANCELED');
    expect(result.pollCount).toBe(1);
    expect(provider.calls.cancel).toHaveLength(1);
  });

  it('propagates non-abort errors thrown by injected sleep between ordinary polls', async () => {
    const provider = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-sleep-error' }],
      statusSequence: [{ status: 'RUNNING' }, { status: 'SUCCEEDED', output: {} }],
    });
    await expect(
      runTask(provider, baseTask, {
        pollIntervalMs: 1,
        sleep: async () => {
          throw new Error('sleep exploded');
        },
      }),
    ).rejects.toThrow('sleep exploded');
  });

  it('propagates non-abort errors thrown by injected sleep after recoverable poll errors', async () => {
    let queries = 0;
    const source: TaskRunnerSource = {
      process: async () => ({ providerTaskId: 'remote-recoverable-sleep' }),
      queryStatus: async () => {
        queries += 1;
        throw new ProviderError(ErrorCode.QUOTA_EXCEEDED, 'slow down');
      },
    };
    await expect(
      runTask(source, baseTask, {
        pollIntervalMs: 1,
        sleep: async () => {
          throw new Error('second sleep exploded');
        },
      }),
    ).rejects.toThrow('second sleep exploded');
    expect(queries).toBe(1);
  });

  it('times out long-running tasks and cancels the remote task', async () => {
    const provider = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-timeout' }],
      statusSequence: [{ status: 'RUNNING' }],
      cancelResult: true,
    });
    const result = await runTask(provider, baseTask, {
      timeoutMs: 15,
      pollIntervalMs: 100,
      maxPollIntervalMs: 100,
    });
    expect(result.status).toBe('TIMED_OUT');
    expect(result.error?.code).toBe(ErrorCode.TIMEOUT);
    expect(result.pollCount).toBe(1);
    expect(provider.calls.cancel).toHaveLength(1);
  });

  it('aborts during a hanging submit and returns CANCELED', async () => {
    const controller = new AbortController();
    const hanging: TaskRunnerSource = {
      process: (_task, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    };
    const pending = runTask(hanging, baseTask, { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    const result = await pending;
    expect(result.status).toBe('CANCELED');
    expect(result.error?.code).toBe(ErrorCode.CANCELLED);
  });

  it('treats timeoutMs <= 0 or Infinity as disabled', async () => {
    const provider = createMockProvider({
      name: 'async',
      processResults: [{ providerTaskId: 'remote-disabled' }],
      statusSequence: [{ status: 'SUCCEEDED', output: {} }],
    });
    const result = await runTask(provider, baseTask, { timeoutMs: 0 });
    expect(result.status).toBe('SUCCEEDED');
    const resultInfinity = await runTask(provider, baseTask, { timeoutMs: Infinity });
    expect(resultInfinity.status).toBe('SUCCEEDED');
  });

  it('ignores late poll completions after cancellation', async () => {
    const gate = deferred<ProviderTaskQueryResult>();
    const controller = new AbortController();
    const source: TaskRunnerSource = {
      process: async () => ({ providerTaskId: 'remote-late' }),
      queryStatus: () => gate.promise,
      cancel: async () => true,
    };
    const pending = runTask(source, baseTask, { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    const result = await pending;
    gate.resolve({ status: 'SUCCEEDED', output: {} });
    expect(result.status).toBe('CANCELED');
  });
});

describe('runTask with ProviderChain', () => {
  it('unpacks chain-prefixed ids for polling and cancellation', async () => {
    const provider = createMockProvider({
      name: 'llms-best',
      processResults: [{ providerTaskId: 'remote-chain-1' }],
      statusSequence: [
        { status: 'RUNNING' },
        {
          status: 'SUCCEEDED',
          output: { video: { url: 'https://cdn/chain.mp4', duration: 5, size: '720p' } },
        },
      ],
    });
    const chain = new ProviderChain({
      providers: { 'llms-best': provider },
      credentials: createCredentials(),
      catalog: createTestCatalog(),
    });

    const result = await runTask(chain, videoTask({ input: { prompt: 'x', duration: 5, resolution: '720p' } }), {
      pollIntervalMs: 1,
      sleep: async () => undefined,
    });

    expect(result.status).toBe('SUCCEEDED');
    expect(result.providerTaskId).toBe('llms-best:remote-chain-1');
    expect(result.output?.video?.url).toBe('https://cdn/chain.mp4');
    expect(result.attempts).toHaveLength(1);
    expect(provider.calls.queryStatus.map((call) => call.providerTaskId)).toEqual([
      'remote-chain-1',
      'remote-chain-1',
    ]);
  });
});
