import { ErrorCode, ProviderError, toProviderErrorInfo } from './errors';
import { defaultSleep, type SleepFn } from './http';
import type {
  ProviderErrorInfo,
  ProviderProcessOptions,
  ProviderTask,
  ProviderTaskAttempt,
  ProviderTaskOutput,
  ProviderTaskQueryResult,
  ProviderTaskStatus,
  TaskProcessResult,
} from './types';

export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_MAX_POLL_INTERVAL_MS = 15_000;
export const DEFAULT_TASK_TIMEOUT_MS = 10 * 60_000;
/** Default number of automatic failovers per `runTask()` call. */
export const DEFAULT_MAX_TASK_FAILOVERS = 1;

export interface TaskRunnerProcessOptions extends ProviderProcessOptions {
  maxAttempts?: number;
  budgetPoints?: number;
}

/** Minimal provider/chain surface used by {@link runTask}. */
export interface TaskRunnerSource {
  process(
    task: ProviderTask,
    options?: TaskRunnerProcessOptions,
  ): Promise<TaskProcessResult & { attempts?: ProviderTaskAttempt[] }>;
  queryStatus?(providerTaskId: string, task?: ProviderTask): Promise<ProviderTaskQueryResult>;
  cancel?(providerTaskId: string, task?: ProviderTask): Promise<boolean>;
  /**
   * Optional: continue a task whose remote work reported `FAILED`, starting at the
   * next backup tier. Only consulted when `RunTaskOptions.failoverOnTaskFailure`
   * is enabled. `ProviderChain.failover` implements this contract.
   */
  failover?(
    providerTaskId: string,
    task: ProviderTask,
    options?: TaskRunnerFailoverOptions,
  ): Promise<TaskProcessResult & { attempts?: ProviderTaskAttempt[] }>;
}

/** Options passed from {@link runTask} to {@link TaskRunnerSource.failover}. */
export interface TaskRunnerFailoverOptions {
  priorAttempts?: ProviderTaskAttempt[];
  failure?: ProviderErrorInfo;
  maxAttempts?: number;
  budgetPoints?: number;
  signal?: AbortSignal;
}

export type RunTaskPhase =
  'accepted' | 'polling' | 'failover' | 'succeeded' | 'failed' | 'canceled' | 'timed_out';

export interface RunTaskUpdate {
  phase: RunTaskPhase;
  status?: ProviderTaskStatus;
  providerTaskId?: string;
  output?: ProviderTaskOutput;
  error?: ProviderErrorInfo;
  attempts?: ProviderTaskAttempt[];
  pollCount: number;
  elapsedMs: number;
}

export interface RunTaskResult {
  status: 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'TIMED_OUT';
  providerTaskId?: string;
  output?: ProviderTaskOutput;
  error?: ProviderErrorInfo;
  attempts?: ProviderTaskAttempt[];
  pollCount: number;
}

export interface RunTaskOptions {
  /** Initial delay between status polls (default 1000 ms). Doubles after each poll. */
  pollIntervalMs?: number;
  /** Upper bound for the poll interval (default 15000 ms). */
  maxPollIntervalMs?: number;
  /**
   * Overall deadline for submit + polling (default 10 minutes).
   * Pass `0` or `Infinity` to disable.
   */
  timeoutMs?: number;
  signal?: AbortSignal;
  onUpdate?: (update: RunTaskUpdate) => void;
  /** Injectable sleep, primarily for tests. */
  sleep?: SleepFn;
  /** Injectable monotonic clock, primarily for tests. */
  now?: () => number;
  /** Optional query override (receives the provider task id returned by `process`). */
  queryStatus?: (providerTaskId: string, task?: ProviderTask) => Promise<ProviderTaskQueryResult>;
  /** Optional cancel override. */
  cancel?: (providerTaskId: string, task?: ProviderTask) => Promise<boolean>;
  /**
   * When `true`, a task that was accepted and later reported `FAILED` by
   * `queryStatus()` is handed to `source.failover` to run on the next backup tier
   * (default `false`). Submit errors, cancellation, timeouts and unknown states
   * never trigger a failover, because the original task may still be billed.
   */
  failoverOnTaskFailure?: boolean;
  /** Maximum automatic failovers per `runTask()` call (default 1). */
  maxTaskFailovers?: number;
  /** Forwarded to the chain's per-task call limit across submit and failover. */
  maxAttempts?: number;
  /** Forwarded to the chain's per-task budget across submit and failover. */
  budgetPoints?: number;
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function errorInfo(code: string, message: string): ProviderErrorInfo {
  return { code, message, recoverability: 'terminal' };
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new ProviderError(ErrorCode.CANCELLED, 'Task canceled'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new ProviderError(ErrorCode.CANCELLED, 'Task canceled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Runs a full media task lifecycle: submit -> exponential-backoff polling -> terminal state,
 * with timeout and `AbortSignal` cancellation.
 *
 * For chains, `providerTaskId` is the prefixed id returned by `ProviderChain.process`
 * (`provider:remoteId`); `ProviderChain.queryStatus` and `cancel` unpack it.
 */
export async function runTask(
  source: TaskRunnerSource,
  task: ProviderTask,
  options: RunTaskOptions = {},
): Promise<RunTaskResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const startedAt = now();
  const pollIntervalMs = positiveNumber(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
  const maxPollIntervalMs = Math.max(
    pollIntervalMs,
    positiveNumber(options.maxPollIntervalMs, DEFAULT_MAX_POLL_INTERVAL_MS),
  );
  const configuredTimeout = options.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
  const timeoutMs =
    configuredTimeout > 0 && Number.isFinite(configuredTimeout) ? configuredTimeout : 0;

  const emit = (update: Omit<RunTaskUpdate, 'elapsedMs'>): void => {
    if (!options.onUpdate) return;
    try {
      options.onUpdate({ ...update, elapsedMs: Math.max(0, now() - startedAt) });
    } catch {
      // Observer errors must not break the task lifecycle.
    }
  };

  if (options.signal?.aborted) {
    const result: RunTaskResult = {
      status: 'CANCELED',
      error: errorInfo(ErrorCode.CANCELLED, 'Task canceled before submission'),
      pollCount: 0,
    };
    emit({ phase: 'canceled', error: result.error, pollCount: 0 });
    return result;
  }

  const controller = new AbortController();
  let abortKind: 'canceled' | 'timed_out' | null = null;
  const onExternalAbort = (): void => {
    if (abortKind) return;
    abortKind = 'canceled';
    controller.abort();
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timeoutHandle =
    timeoutMs > 0
      ? setTimeout(() => {
          if (abortKind) return;
          abortKind = 'timed_out';
          controller.abort();
        }, timeoutMs)
      : undefined;

  let providerTaskId: string | undefined;
  let attempts: ProviderTaskAttempt[] | undefined;
  let pollCount = 0;
  let failoverCount = 0;
  const requestedMaxFailovers = options.maxTaskFailovers;
  const maxTaskFailovers =
    requestedMaxFailovers === undefined || !Number.isFinite(requestedMaxFailovers)
      ? DEFAULT_MAX_TASK_FAILOVERS
      : Math.max(0, Math.floor(requestedMaxFailovers));

  const cancelledProviderTaskIds = new Set<string>();

  /**
   * Best-effort cancellation of one remote task id. Hosts must not assume the
   * upstream can always revoke work; failures are swallowed. Ids are cancelled
   * at most once, so a failover that returns late does not double-cancel.
   */
  const cancelProviderTask = async (id: string | undefined): Promise<void> => {
    if (!id || cancelledProviderTaskIds.has(id)) return;
    cancelledProviderTaskIds.add(id);
    const cancelFn = options.cancel ?? source.cancel?.bind(source);
    if (!cancelFn) return;
    try {
      await cancelFn(id, task);
    } catch {
      // Best-effort only.
    }
  };

  const cancelRemote = (): Promise<void> => cancelProviderTask(providerTaskId);

  const finishAborted = async (): Promise<RunTaskResult> => {
    await cancelRemote();
    if (abortKind === 'timed_out') {
      const error = errorInfo(ErrorCode.TIMEOUT, `Task timed out after ${timeoutMs}ms`);
      emit({
        phase: 'timed_out',
        ...(providerTaskId !== undefined ? { providerTaskId } : {}),
        error,
        ...(attempts !== undefined ? { attempts } : {}),
        pollCount,
      });
      return {
        status: 'TIMED_OUT',
        ...(providerTaskId !== undefined ? { providerTaskId } : {}),
        error,
        ...(attempts !== undefined ? { attempts } : {}),
        pollCount,
      };
    }
    const error = errorInfo(ErrorCode.CANCELLED, 'Task canceled by caller');
    emit({
      phase: 'canceled',
      ...(providerTaskId !== undefined ? { providerTaskId } : {}),
      error,
      ...(attempts !== undefined ? { attempts } : {}),
      pollCount,
    });
    return {
      status: 'CANCELED',
      ...(providerTaskId !== undefined ? { providerTaskId } : {}),
      error,
      ...(attempts !== undefined ? { attempts } : {}),
      pollCount,
    };
  };

  try {
    let processResult: TaskProcessResult & { attempts?: ProviderTaskAttempt[] };
    try {
      processResult = await raceWithAbort(
        source.process(task, {
          signal: controller.signal,
          ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
          ...(options.budgetPoints !== undefined ? { budgetPoints: options.budgetPoints } : {}),
        }),
        controller.signal,
      );
    } catch (error) {
      if (abortKind) return await finishAborted();
      processResult = {
        error: toProviderErrorInfo(error, {
          fallbackCode: ErrorCode.PROVIDER_ERROR,
          fallbackRecoverability: 'terminal',
        }),
      };
    }

    attempts = processResult.attempts;
    if (abortKind) return await finishAborted();

    if (processResult.error) {
      emit({
        phase: 'failed',
        error: processResult.error,
        ...(attempts !== undefined ? { attempts } : {}),
        pollCount,
      });
      return {
        status: 'FAILED',
        error: processResult.error,
        ...(attempts !== undefined ? { attempts } : {}),
        pollCount,
      };
    }

    if (!processResult.providerTaskId) {
      emit({
        phase: 'succeeded',
        ...(processResult.output !== undefined ? { output: processResult.output } : {}),
        ...(attempts !== undefined ? { attempts } : {}),
        pollCount,
      });
      return {
        status: 'SUCCEEDED',
        ...(processResult.output !== undefined ? { output: processResult.output } : {}),
        ...(attempts !== undefined ? { attempts } : {}),
        pollCount,
      };
    }

    providerTaskId = processResult.providerTaskId;
    emit({
      phase: 'accepted',
      status: 'PENDING',
      providerTaskId,
      ...(attempts !== undefined ? { attempts } : {}),
      pollCount,
    });

    const queryFn =
      options.queryStatus ?? (source.queryStatus ? source.queryStatus.bind(source) : undefined);
    if (!queryFn) {
      const error = errorInfo(
        ErrorCode.UNSUPPORTED_OPERATION,
        `Provider returned task id "${providerTaskId}" but does not support queryStatus`,
      );
      emit({
        phase: 'failed',
        providerTaskId,
        error,
        ...(attempts !== undefined ? { attempts } : {}),
        pollCount,
      });
      return {
        status: 'FAILED',
        providerTaskId,
        error,
        ...(attempts !== undefined ? { attempts } : {}),
        pollCount,
      };
    }

    let interval = pollIntervalMs;
    for (;;) {
      if (abortKind) return await finishAborted();

      pollCount += 1;
      let queryResult: ProviderTaskQueryResult;
      try {
        queryResult = await raceWithAbort(queryFn(providerTaskId, task), controller.signal);
      } catch (error) {
        if (abortKind) return await finishAborted();
        const info = toProviderErrorInfo(error, {
          fallbackCode: ErrorCode.PROVIDER_ERROR,
          fallbackRecoverability: 'terminal',
        });
        if (info.recoverability === 'recoverable') {
          emit({
            phase: 'polling',
            status: 'RUNNING',
            providerTaskId,
            error: info,
            ...(attempts !== undefined ? { attempts } : {}),
            pollCount,
          });
          try {
            await sleep(interval, controller.signal);
          } catch (error) {
            if (abortKind || controller.signal.aborted) return await finishAborted();
            throw error;
          }
          interval = Math.min(interval * 2, maxPollIntervalMs);
          continue;
        }
        emit({
          phase: 'failed',
          providerTaskId,
          error: info,
          ...(attempts !== undefined ? { attempts } : {}),
          pollCount,
        });
        return {
          status: 'FAILED',
          providerTaskId,
          error: info,
          ...(attempts !== undefined ? { attempts } : {}),
          pollCount,
        };
      }

      if (abortKind) return await finishAborted();

      emit({
        phase: 'polling',
        status: queryResult.status,
        providerTaskId,
        ...(queryResult.output !== undefined ? { output: queryResult.output } : {}),
        ...(queryResult.error !== undefined ? { error: queryResult.error } : {}),
        ...(attempts !== undefined ? { attempts } : {}),
        pollCount,
      });

      if (queryResult.status === 'SUCCEEDED') {
        emit({
          phase: 'succeeded',
          status: 'SUCCEEDED',
          providerTaskId,
          ...(queryResult.output !== undefined ? { output: queryResult.output } : {}),
          ...(attempts !== undefined ? { attempts } : {}),
          pollCount,
        });
        return {
          status: 'SUCCEEDED',
          providerTaskId,
          ...(queryResult.output !== undefined ? { output: queryResult.output } : {}),
          ...(attempts !== undefined ? { attempts } : {}),
          pollCount,
        };
      }

      if (queryResult.status === 'FAILED') {
        const error =
          queryResult.error ?? errorInfo(ErrorCode.PROVIDER_ERROR, 'Provider task failed');

        // P0: a task the provider accepted and then reported FAILED can be moved to
        // the next backup tier. Only this definite FAILED path qualifies: submit
        // errors, cancellation, timeouts and unknown states keep the original task,
        // which may still be running and billed upstream.
        const failoverFn =
          options.failoverOnTaskFailure && failoverCount < maxTaskFailovers
            ? source.failover?.bind(source)
            : undefined;
        if (failoverFn) {
          failoverCount += 1;
          const failedProviderTaskId: string = providerTaskId ?? '';
          emit({
            phase: 'failover',
            status: 'FAILED',
            providerTaskId: failedProviderTaskId,
            error,
            ...(attempts !== undefined ? { attempts } : {}),
            pollCount,
          });

          let failoverResult:
            (TaskProcessResult & { attempts?: ProviderTaskAttempt[] }) | undefined;
          const trackLateResult = (
            late: TaskProcessResult & { attempts?: ProviderTaskAttempt[] },
          ): void => {
            // The caller already got CANCELED/TIMED_OUT; if the backup accepted the
            // job anyway, cancel it so it does not keep running and billing.
            if (late.providerTaskId) void cancelProviderTask(late.providerTaskId);
          };
          try {
            const failoverPromise = failoverFn(failedProviderTaskId, task, {
              ...(attempts !== undefined ? { priorAttempts: attempts } : {}),
              failure: error,
              ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
              ...(options.budgetPoints !== undefined ? { budgetPoints: options.budgetPoints } : {}),
              signal: controller.signal,
            });
            void failoverPromise.then(trackLateResult, () => undefined);
            failoverResult = await raceWithAbort(failoverPromise, controller.signal);
          } catch (failoverError) {
            if (abortKind) return await finishAborted();
            failoverResult = {
              error: toProviderErrorInfo(failoverError, {
                fallbackCode: ErrorCode.PROVIDER_ERROR,
                fallbackRecoverability: 'terminal',
              }),
            };
          }

          if (abortKind) return await finishAborted();
          if (failoverResult.attempts !== undefined) attempts = failoverResult.attempts;

          if (failoverResult.error) {
            emit({
              phase: 'failed',
              status: 'FAILED',
              providerTaskId: failedProviderTaskId,
              error: failoverResult.error,
              ...(attempts !== undefined ? { attempts } : {}),
              pollCount,
            });
            return {
              status: 'FAILED',
              providerTaskId: failedProviderTaskId,
              error: failoverResult.error,
              ...(attempts !== undefined ? { attempts } : {}),
              pollCount,
            };
          }

          if (!failoverResult.providerTaskId) {
            emit({
              phase: 'succeeded',
              status: 'SUCCEEDED',
              ...(failoverResult.output !== undefined ? { output: failoverResult.output } : {}),
              ...(attempts !== undefined ? { attempts } : {}),
              pollCount,
            });
            return {
              status: 'SUCCEEDED',
              ...(failoverResult.output !== undefined ? { output: failoverResult.output } : {}),
              ...(attempts !== undefined ? { attempts } : {}),
              pollCount,
            };
          }

          providerTaskId = failoverResult.providerTaskId;
          interval = pollIntervalMs;
          emit({
            phase: 'accepted',
            status: 'PENDING',
            providerTaskId,
            ...(attempts !== undefined ? { attempts } : {}),
            pollCount,
          });
          continue;
        }

        emit({
          phase: 'failed',
          status: 'FAILED',
          providerTaskId,
          error,
          ...(attempts !== undefined ? { attempts } : {}),
          pollCount,
        });
        return {
          status: 'FAILED',
          providerTaskId,
          error,
          ...(attempts !== undefined ? { attempts } : {}),
          pollCount,
        };
      }

      if (queryResult.status === 'CANCELED') {
        const error =
          queryResult.error ?? errorInfo(ErrorCode.CANCELLED, 'Provider task was canceled');
        emit({
          phase: 'canceled',
          status: 'CANCELED',
          providerTaskId,
          error,
          ...(attempts !== undefined ? { attempts } : {}),
          pollCount,
        });
        return {
          status: 'CANCELED',
          providerTaskId,
          error,
          ...(attempts !== undefined ? { attempts } : {}),
          pollCount,
        };
      }

      try {
        await sleep(interval, controller.signal);
      } catch (error) {
        if (abortKind || controller.signal.aborted) return await finishAborted();
        throw error;
      }
      interval = Math.min(interval * 2, maxPollIntervalMs);
    }
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

/** Re-exported for convenience when callers only import the task runner. */
export { ProviderError };
