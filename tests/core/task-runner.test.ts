import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_POLL_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TASK_TIMEOUT_MS,
  ErrorCode,
  JsonModelCatalog,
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
        {
          error: {
            code: ErrorCode.CONTENT_REJECTED,
            message: 'blocked',
            recoverability: 'terminal',
          },
        },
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
    expect(statuses).toEqual([
      'PENDING',
      'PENDING',
      'RUNNING',
      'RUNNING',
      'SUCCEEDED',
      'SUCCEEDED',
    ]);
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
          error: {
            code: ErrorCode.CONTENT_REJECTED,
            message: 'blocked',
            recoverability: 'terminal',
          },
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
      {
        ...provider,
        queryStatus: provider.queryStatus?.bind(provider),
        cancel: provider.cancel?.bind(provider),
      },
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

    const result = await runTask(
      chain,
      videoTask({ input: { prompt: 'x', duration: 5, resolution: '720p' } }),
      {
        pollIntervalMs: 1,
        sleep: async () => undefined,
      },
    );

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

describe('runTask: failover after a remote FAILED', () => {
  function chainFor(
    primary: ReturnType<typeof createMockProvider>,
    backup: ReturnType<typeof createMockProvider>,
  ): ProviderChain {
    return new ProviderChain({
      providers: { primary, backup },
      credentials: createCredentials({
        backup: { apiKey: 'backup-key', baseUrl: 'https://backup.example' },
      }),
      catalog: new JsonCatalogForFailover(),
    });
  }

  // Two-tier catalog for VIDEO_GENERATION on the logical model `failover-video`.
  class JsonCatalogForFailover extends JsonModelCatalog {
    constructor() {
      super({
        models: [
          {
            id: 'failover-video',
            cost: 12,
            providerChain: [
              {
                providerName: 'primary',
                providerModel: 'primary-model',
                taskTypes: ['VIDEO_GENERATION'],
                priority: 1,
                enabled: true,
              },
              {
                providerName: 'backup',
                providerModel: 'backup-model',
                taskTypes: ['VIDEO_GENERATION'],
                priority: 2,
                enabled: true,
              },
            ],
          },
        ],
      });
    }
  }

  const failoverTask = videoTask({
    id: 'video-failover-1',
    model: 'failover-video',
    input: { prompt: 'a paper boat', duration: 5, resolution: '720p' },
  });

  const failedStatus: ProviderTaskQueryResult = {
    status: 'FAILED',
    error: {
      code: ErrorCode.PROVIDER_UNAVAILABLE,
      message: 'remote render died',
      recoverability: 'terminal',
    },
  };

  it('moves to the backup tier and reports two attempts', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-primary' }],
      statusSequence: [failedStatus],
    });
    const backup = createMockProvider({
      name: 'backup',
      processResults: [{ providerTaskId: 'remote-backup' }],
      statusSequence: [
        {
          status: 'SUCCEEDED',
          output: { video: { url: 'https://cdn/backup.mp4', duration: 5, size: '720p' } },
        },
      ],
    });
    const chain = chainFor(primary, backup);

    const result = await runTask(chain, failoverTask, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
      failoverOnTaskFailure: true,
    });

    expect(result.status).toBe('SUCCEEDED');
    expect(result.providerTaskId).toBe('backup:remote-backup');
    expect(result.output?.video?.url).toBe('https://cdn/backup.mp4');
    expect(primary.calls.process).toHaveLength(1);
    expect(backup.calls.process).toHaveLength(1);
    expect(
      result.attempts?.map((attempt) => [attempt.providerName, attempt.status, attempt.tier]),
    ).toEqual([
      ['primary', 'accepted', 1],
      ['backup', 'accepted', 2],
    ]);
    expect(result.attempts?.[1]?.fallbackFrom?.providerName).toBe('primary');
  });

  it('is off by default and does not fail over submit errors, timeouts or cancellation', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-primary' }],
      statusSequence: [failedStatus],
    });
    const backup = createMockProvider({
      name: 'backup',
      processResults: [{ providerTaskId: 'remote-backup' }],
    });

    // Default off.
    const off = await runTask(chainFor(primary, backup), failoverTask, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
    });
    expect(off.status).toBe('FAILED');
    expect(backup.calls.process).toHaveLength(0);

    // Submit error, even with the switch on.
    const rejected = createMockProvider({
      name: 'primary',
      processResults: [
        {
          error: {
            code: ErrorCode.CONTENT_REJECTED,
            message: 'blocked',
            recoverability: 'terminal',
          },
        },
      ],
    });
    const submitFailure = await runTask(chainFor(rejected, backup), failoverTask, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
      failoverOnTaskFailure: true,
    });
    expect(submitFailure.status).toBe('FAILED');
    expect(backup.calls.process).toHaveLength(0);

    // Timeout while the remote task is still running.
    const slow = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-slow' }],
      statusSequence: [{ status: 'RUNNING' }],
    });
    const timedOut = await runTask(chainFor(slow, backup), failoverTask, {
      timeoutMs: 10,
      pollIntervalMs: 20,
      maxPollIntervalMs: 20,
      failoverOnTaskFailure: true,
    });
    expect(timedOut.status).toBe('TIMED_OUT');
    expect(backup.calls.process).toHaveLength(0);

    // Explicit cancellation.
    const controller = new AbortController();
    const running = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-running' }],
      statusSequence: [{ status: 'RUNNING' }],
    });
    const canceled = await runTask(chainFor(running, backup), failoverTask, {
      pollIntervalMs: 30,
      signal: controller.signal,
      failoverOnTaskFailure: true,
      onUpdate: (update) => {
        if (update.phase === 'polling') controller.abort();
      },
    });
    expect(canceled.status).toBe('CANCELED');
    expect(backup.calls.process).toHaveLength(0);
  });

  it('honors maxTaskFailovers and survives a throwing failover hook', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-primary' }],
      statusSequence: [failedStatus],
    });
    const backup = createMockProvider({
      name: 'backup',
      processResults: [{ providerTaskId: 'remote-backup' }],
      statusSequence: [failedStatus],
    });

    const zero = await runTask(chainFor(primary, backup), failoverTask, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
      failoverOnTaskFailure: true,
      maxTaskFailovers: 0,
    });
    expect(zero.status).toBe('FAILED');
    expect(backup.calls.process).toHaveLength(0);

    // One failover per call: primary FAILED -> backup FAILED -> stop.
    const single = await runTask(chainFor(primary, backup), failoverTask, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
      failoverOnTaskFailure: true,
    });
    expect(single.status).toBe('FAILED');
    expect(backup.calls.process).toHaveLength(1);
    expect(single.attempts?.map((attempt) => attempt.status)).toEqual(['accepted', 'accepted']);

    const throwing = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-primary' }],
      statusSequence: [failedStatus],
    });
    const source: TaskRunnerSource = {
      process: (task, options) => throwing.process(task, options),
      queryStatus: (id, task) =>
        throwing.queryStatus?.(id, task) ?? Promise.resolve({ status: 'FAILED' }),
      failover: async () => {
        throw new Error('failover exploded');
      },
    };
    const failed = await runTask(source, failoverTask, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
      failoverOnTaskFailure: true,
    });
    expect(failed.status).toBe('FAILED');
    expect(failed.error?.code).toBe(ErrorCode.PROVIDER_ERROR);
  });

  it('propagates the task budget across submit and failover', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-primary' }],
      statusSequence: [failedStatus],
    });
    const backup = createMockProvider({
      name: 'backup',
      processResults: [{ providerTaskId: 'remote-backup' }],
    });
    const result = await runTask(chainFor(primary, backup), failoverTask, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
      failoverOnTaskFailure: true,
      budgetPoints: 12,
    });
    // The primary already consumed the whole 12-point budget, so the backup tier is
    // never called and the budget guardrail surfaces directly.
    expect(result.status).toBe('FAILED');
    expect(result.error?.code).toBe(ErrorCode.TASK_BUDGET_EXCEEDED);
    expect(backup.calls.process).toHaveLength(0);
  });
});

describe('runTask: cancellation during failover', () => {
  const failoverTask = videoTask({
    id: 'video-cancel-failover',
    model: 'failover-video',
    input: { prompt: 'a paper boat', duration: 5, resolution: '720p' },
  });

  const failedStatus: ProviderTaskQueryResult = {
    status: 'FAILED',
    error: {
      code: ErrorCode.PROVIDER_UNAVAILABLE,
      message: 'remote render died',
      recoverability: 'terminal',
    },
  };

  function catalog(): JsonModelCatalog {
    return new JsonModelCatalog({
      models: [
        {
          id: 'failover-video',
          cost: 12,
          providerChain: [
            {
              providerName: 'primary',
              providerModel: 'primary-model',
              taskTypes: ['VIDEO_GENERATION'],
              priority: 1,
              enabled: true,
            },
            {
              providerName: 'backup',
              providerModel: 'backup-model',
              taskTypes: ['VIDEO_GENERATION'],
              priority: 2,
              enabled: true,
            },
          ],
        },
      ],
    });
  }

  it('cancels a backup task id that arrives after the caller already canceled', async () => {
    const cancelled: string[] = [];
    let releaseBackup!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBackup = resolve;
    });
    const primary: TaskRunnerSource = {
      process: async () => ({ providerTaskId: 'primary:job-1' }),
      queryStatus: async () => failedStatus,
      cancel: async (id) => {
        cancelled.push(id);
        return true;
      },
    };
    const backup: TaskRunnerSource = {
      process: async () => {
        await gate;
        return { providerTaskId: 'backup:late-job' };
      },
      queryStatus: async () => ({ status: 'SUCCEEDED', output: {} }),
      cancel: async (id) => {
        cancelled.push(id);
        return true;
      },
    };
    const chain = new ProviderChain({
      providers: { primary, backup },
      credentials: createCredentials({
        backup: { apiKey: 'backup-key', baseUrl: 'https://backup.example' },
      }),
      catalog: catalog(),
    });
    const controller = new AbortController();
    const pending = runTask(chain, failoverTask, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
      failoverOnTaskFailure: true,
      signal: controller.signal,
      onUpdate: (update) => {
        if (update.phase === 'failover') setTimeout(() => controller.abort(), 0);
      },
    });

    const result = await pending;
    expect(result.status).toBe('CANCELED');
    // The caller returns before the backup id exists, so only the old id is canceled.
    expect(cancelled).toEqual(['primary:job-1']);

    releaseBackup();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Once the late backup id arrives it is canceled too, exactly once, and no
    // further failover happens.
    expect(cancelled).toEqual(['primary:job-1', 'backup:late-job']);
  });

  it('cancels a failover that resolves while a timeout is being enforced', async () => {
    const cancelled: string[] = [];
    const primary: TaskRunnerSource = {
      process: async () => ({ providerTaskId: 'primary:job-2' }),
      queryStatus: async () => failedStatus,
      cancel: async (id) => {
        cancelled.push(id);
        return true;
      },
    };
    const backup: TaskRunnerSource = {
      process: () =>
        new Promise((resolve) => {
          // Resolves just after the timeout fires.
          setTimeout(() => resolve({ providerTaskId: 'backup:late-job-2' }), 12);
        }),
      queryStatus: async () => ({ status: 'SUCCEEDED', output: {} }),
      cancel: async (id) => {
        cancelled.push(id);
        return true;
      },
    };
    const chain = new ProviderChain({
      providers: { primary, backup },
      credentials: createCredentials({
        backup: { apiKey: 'backup-key', baseUrl: 'https://backup.example' },
      }),
      catalog: catalog(),
    });

    const result = await runTask(chain, failoverTask, {
      timeoutMs: 10,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      failoverOnTaskFailure: true,
    });
    expect(result.status).toBe('TIMED_OUT');
    expect(result.error?.code).toBe(ErrorCode.TIMEOUT);

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(cancelled).toContain('primary:job-2');
    expect(cancelled).toContain('backup:late-job-2');
    expect(cancelled).toHaveLength(2);
  });
});
