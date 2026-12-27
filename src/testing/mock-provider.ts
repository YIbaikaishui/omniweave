import type {
  AIProvider,
  ProviderProcessOptions,
  ProviderTask,
  ProviderTaskQueryResult,
  TaskProcessResult,
} from '../core/types';

export interface MockProviderCalls {
  process: Array<{ task: ProviderTask; options?: ProviderProcessOptions }>;
  queryStatus: Array<{ providerTaskId: string; task?: ProviderTask }>;
  cancel: Array<{ providerTaskId: string; task?: ProviderTask }>;
}

export interface MockProviderOptions {
  name?: string;
  /** Custom process behavior. Takes precedence over `processResults`. */
  onProcess?: (
    task: ProviderTask,
    options: ProviderProcessOptions | undefined,
    callIndex: number,
  ) => TaskProcessResult | Promise<TaskProcessResult>;
  /** Queued process results; the last entry repeats once the queue is exhausted. */
  processResults?: TaskProcessResult[];
  onQueryStatus?: (
    providerTaskId: string,
    task: ProviderTask | undefined,
    callIndex: number,
  ) => ProviderTaskQueryResult | Promise<ProviderTaskQueryResult>;
  /** Queued status results; the last entry repeats once the queue is exhausted. */
  statusSequence?: ProviderTaskQueryResult[];
  cancelResult?: boolean | ((providerTaskId: string, task?: ProviderTask) => boolean | Promise<boolean>);
  /** Optional artificial latency in milliseconds. */
  latencyMs?: number;
}

export interface MockProvider extends AIProvider {
  readonly name: string;
  readonly calls: MockProviderCalls;
  reset(): void;
}

const DEFAULT_PROCESS_RESULT: TaskProcessResult = {
  output: { images: [{ url: 'https://mock.omniweave.dev/image.png' }] },
};

const DEFAULT_STATUS_RESULT: ProviderTaskQueryResult = {
  status: 'SUCCEEDED',
  output: {
    video: { url: 'https://mock.omniweave.dev/video.mp4', duration: 5, size: '720p' },
  },
};

function delay(ms: number | undefined): Promise<void> {
  if (ms === undefined || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * In-memory {@link AIProvider} double for tests, examples and offline prototyping.
 * Call logs are plain arrays, so it works without any test runner.
 */
export function createMockProvider(options: MockProviderOptions = {}): MockProvider {
  const calls: MockProviderCalls = { process: [], queryStatus: [], cancel: [] };
  const processQueue = [...(options.processResults ?? [])];
  const statusQueue = [...(options.statusSequence ?? [])];

  const provider: MockProvider = {
    name: options.name ?? 'mock',
    calls,
    reset() {
      calls.process.length = 0;
      calls.queryStatus.length = 0;
      calls.cancel.length = 0;
      processQueue.length = 0;
      if (options.processResults) processQueue.push(...options.processResults);
      statusQueue.length = 0;
      if (options.statusSequence) statusQueue.push(...options.statusSequence);
    },
    async process(task, processOptions) {
      const index = calls.process.length;
      calls.process.push({ task, ...(processOptions ? { options: processOptions } : {}) });
      await delay(options.latencyMs);
      if (options.onProcess) {
        return options.onProcess(task, processOptions, index);
      }
      if (processQueue.length > 1) return processQueue.shift() as TaskProcessResult;
      return processQueue[0] ?? DEFAULT_PROCESS_RESULT;
    },
    async queryStatus(providerTaskId, task) {
      const index = calls.queryStatus.length;
      calls.queryStatus.push({ providerTaskId, ...(task ? { task } : {}) });
      await delay(options.latencyMs);
      if (options.onQueryStatus) {
        return options.onQueryStatus(providerTaskId, task, index);
      }
      if (statusQueue.length > 1) return statusQueue.shift() as ProviderTaskQueryResult;
      return statusQueue[0] ?? DEFAULT_STATUS_RESULT;
    },
    async cancel(providerTaskId, task) {
      calls.cancel.push({ providerTaskId, ...(task ? { task } : {}) });
      await delay(options.latencyMs);
      if (typeof options.cancelResult === 'function') {
        return options.cancelResult(providerTaskId, task);
      }
      return options.cancelResult ?? true;
    },
  };

  return provider;
}
