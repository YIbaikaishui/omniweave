import {
  errorFromHttpStatus,
  ErrorCode,
  isProviderError,
  ProviderError,
  toProviderError,
} from './errors';
import { asRecord, readString, safeJsonParse } from './json';
import { bodySnippet, isUpstreamResponseError, readUpstreamJson } from './upstream-response';
import { DEFAULT_RETRY, type RetryConfig } from './types';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface HttpClientOptions {
  /** Injectable fetch implementation. Defaults to `globalThis.fetch` at call time. */
  fetch?: FetchLike;
  /** Default retry policy for every request made by this client. */
  retry?: Partial<RetryConfig>;
  /** Injectable sleep, useful in tests to avoid real backoff waits. */
  sleep?: SleepFn;
  /** Injectable random source for jitter in [0, 1). */
  random?: () => number;
  /** Injectable clock for Retry-After HTTP-date parsing. */
  now?: () => number;
  defaultTimeoutMs?: number;
  onRetry?: (info: { attempt: number; delayMs: number; error: ProviderError }) => void;
}

export interface HttpRequestConfig {
  method?: 'GET' | 'POST' | 'DELETE' | 'PUT' | 'PATCH';
  headers?: Record<string, string>;
  body?: BodyInit;
  timeout?: number;
  retry?: Partial<RetryConfig>;
  signal?: AbortSignal;
  providerName?: string;
  providerModel?: string;
  /** Human-readable expectation used in upstream-response errors. */
  expectation?: string;
  structureHint?: string;
  /**
   * Extra retry predicate. Evaluated only when the default rules say "do not retry",
   * so callers can opt specific 4xx responses (for example channel-unavailable) into
   * retries without making every 4xx retryable.
   */
  retryOn?: (error: ProviderError) => boolean;
}

export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

function abortError(): ProviderError {
  return new ProviderError(ErrorCode.CANCELLED, 'Request canceled by caller', {
    recoverability: 'terminal',
    messageKey: 'CANCELLED',
  });
}

/** Default abort-aware sleep implementation. */
export const defaultSleep: SleepFn = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    if (ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function normalizeRetry(
  base: Partial<RetryConfig> | undefined,
  override: Partial<RetryConfig> | undefined,
): RetryConfig {
  const merged = { ...DEFAULT_RETRY, ...base, ...override };
  return {
    maxRetries: Math.max(0, Math.floor(Number.isFinite(merged.maxRetries) ? merged.maxRetries : 0)),
    baseDelay: Math.max(0, Number.isFinite(merged.baseDelay) ? merged.baseDelay : 0),
    maxDelay: Math.max(0, Number.isFinite(merged.maxDelay) ? merged.maxDelay : 0),
    factor: Math.max(1, Number.isFinite(merged.factor) ? (merged.factor as number) : 2),
    jitter: Math.min(1, Math.max(0, Number.isFinite(merged.jitter) ? (merged.jitter as number) : 0)),
    idempotentOnly: merged.idempotentOnly === true,
  };
}

/** Parses a Retry-After header (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (
    Number.isFinite(dateMs) &&
    /(?:GMT|UTC|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i.test(trimmed)
  ) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

/** Exponential backoff with bounded multiplicative jitter. */
export function computeBackoffDelay(
  attempt: number,
  retry: Pick<RetryConfig, 'baseDelay' | 'maxDelay' | 'factor' | 'jitter'>,
  random: () => number = Math.random,
): number {
  const factor = retry.factor ?? 2;
  const jitter = Math.min(1, Math.max(0, retry.jitter ?? 0.2));
  const capped = Math.min(retry.baseDelay * Math.pow(factor, attempt), retry.maxDelay);
  const sample = Math.min(1, Math.max(0, random()));
  const multiplier = 1 - jitter + sample * 2 * jitter;
  return Math.max(0, Math.round(capped * multiplier));
}

const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS', 'DELETE']);

function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase());
}

/**
 * True when a failed request may nonetheless have been accepted upstream: a
 * timeout or network failure happened after the request was sent, and a 5xx/408
 * response can arrive after a gateway already queued the job.
 */
function mayHaveReachedUpstream(error: ProviderError): boolean {
  if (error.code === ErrorCode.TIMEOUT || error.code === ErrorCode.NETWORK_ERROR) {
    return true;
  }
  return error.status !== undefined && (error.status === 408 || error.status >= 500);
}

function isDefaultRetryable(error: ProviderError, method: string, retry: RetryConfig): boolean {
  // With `idempotentOnly`, the default rules never resend a non-idempotent
  // request (for example a paid POST submission) because the outcome of the
  // failed attempt is unknown. `retryOn` can still opt specific responses in.
  if (retry.idempotentOnly === true && !isIdempotentMethod(method)) {
    return false;
  }
  if (error.status !== undefined) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return (
    error.recoverability === 'recoverable' &&
    (error.code === ErrorCode.NETWORK_ERROR ||
      error.code === ErrorCode.TIMEOUT ||
      error.code === ErrorCode.PROVIDER_UNAVAILABLE)
  );
}

function extractHttpDetail(text: string): string {
  const parsed = safeJsonParse(text);
  const record = asRecord(parsed);
  if (record) {
    const nestedError = asRecord(record.error);
    const message =
      readString(nestedError, 'message', 'reason') ??
      readString(record, 'message', 'reason', 'msg');
    if (message) return message;
    if (typeof record.error === 'string' && record.error.trim()) {
      return record.error.trim();
    }
  }
  const trimmed = text.trim();
  return trimmed ? bodySnippet(trimmed) : '';
}

/**
 * Shared HTTP JSON client with timeout, bounded retries, Retry-After support and
 * upstream response validation.
 *
 * Retry policy:
 * - retries 5xx, 408, 429, network errors and timeouts;
 * - never retries other 4xx responses unless `retryOn` explicitly opts in;
 * - never retries {@link LlmUpstreamResponseError} (malformed 2xx bodies);
 * - never retries once the caller's AbortSignal is aborted;
 * - with `retry.idempotentOnly`, only retries idempotent methods by default and
 *   marks a non-idempotent failure whose outcome is unknown with
 *   `details.requestOutcomeUnknown = true`, so it is neither resent nor failed
 *   over to another provider.
 */
export class HttpClient {
  private readonly fetchOption?: FetchLike;
  private readonly defaultRetry: Partial<RetryConfig>;
  private readonly sleepFn: SleepFn;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;
  private readonly defaultTimeoutMs: number;
  private readonly onRetry?: HttpClientOptions['onRetry'];

  constructor(options: HttpClientOptions = {}) {
    if (options.fetch !== undefined) this.fetchOption = options.fetch;
    this.defaultRetry = options.retry ?? {};
    this.sleepFn = options.sleep ?? defaultSleep;
    this.randomFn = options.random ?? Math.random;
    this.nowFn = options.now ?? Date.now;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    if (options.onRetry !== undefined) this.onRetry = options.onRetry;
  }

  /** The effective fetch function, resolved lazily so test stubs are respected. */
  get fetchImpl(): FetchLike {
    return this.fetchOption ?? (globalThis.fetch as FetchLike);
  }

  async requestJson<T>(url: string, config: HttpRequestConfig = {}): Promise<T> {
    const method = config.method ?? 'GET';
    const retry = normalizeRetry(this.defaultRetry, config.retry);
    const timeoutMs =
      config.timeout !== undefined && config.timeout > 0 ? config.timeout : this.defaultTimeoutMs;
    const providerContext = {
      ...(config.providerName !== undefined ? { providerName: config.providerName } : {}),
      ...(config.providerModel !== undefined ? { providerModel: config.providerModel } : {}),
    };

    let lastError: ProviderError | undefined;

    for (let attempt = 0; attempt <= retry.maxRetries; attempt += 1) {
      if (config.signal?.aborted) {
        throw new ProviderError(ErrorCode.CANCELLED, 'Request canceled by caller', {
          recoverability: 'terminal',
          providerName: config.providerName,
          providerModel: config.providerModel,
        });
      }

      try {
        return await this.executeOnce<T>(url, method, config, timeoutMs);
      } catch (rawError) {
        if (isUpstreamResponseError(rawError)) {
          throw rawError;
        }

        if (config.signal?.aborted) {
          throw new ProviderError(ErrorCode.CANCELLED, 'Request canceled by caller', {
            recoverability: 'terminal',
            providerName: config.providerName,
            providerModel: config.providerModel,
            cause: rawError,
          });
        }

        // A ProviderError, or an equivalent error from another omniweave copy:
        // rebuild it locally so the original code/recoverability and retry decision survive.
        const error = isProviderError(rawError)
          ? toProviderError(rawError, providerContext)
          : new ProviderError(ErrorCode.NETWORK_ERROR, errorMessage(rawError), {
              recoverability: 'recoverable',
              providerName: config.providerName,
              providerModel: config.providerModel,
              cause: rawError,
            });

        lastError = error;
        const canRetryByRule =
          isDefaultRetryable(error, method, retry) || Boolean(config.retryOn?.(error));
        if (!canRetryByRule || attempt >= retry.maxRetries) {
          throw this.withRequestOutcomeUnknown(error, method, retry);
        }

        const delayMs =
          error.retryAfterMs !== undefined
            ? Math.max(0, error.retryAfterMs)
            : computeBackoffDelay(attempt, retry, this.randomFn);
        this.onRetry?.({ attempt: attempt + 1, delayMs, error });
        try {
          await this.sleepFn(delayMs, config.signal);
        } catch (sleepError) {
          if (isProviderError(sleepError)) throw toProviderError(sleepError, providerContext);
          throw new ProviderError(
            ErrorCode.CANCELLED,
            'Request canceled by caller',
            {
              recoverability: 'terminal',
              providerName: config.providerName,
              providerModel: config.providerModel,
              cause: sleepError,
            },
          );
        }
      }
    }

    throw (
      lastError ??
      new ProviderError(ErrorCode.PROVIDER_ERROR, `Request failed: ${method} ${url}`, {
        ...providerContext,
      })
    );
  }

  /**
   * In `idempotentOnly` mode, annotates a non-idempotent failure whose outcome
   * is unknown (timeout, network error or a possibly-accepted 5xx/408) with
   * `details.requestOutcomeUnknown = true`. Code, message, status and
   * recoverability stay intact; provider chains read the flag to stop instead
   * of re-dispatching a job that may already be running and billing. Every
   * other case returns the original error unchanged.
   */
  private withRequestOutcomeUnknown(
    error: ProviderError,
    method: string,
    retry: RetryConfig,
  ): ProviderError {
    if (retry.idempotentOnly !== true || isIdempotentMethod(method) || !mayHaveReachedUpstream(error)) {
      return error;
    }
    return new ProviderError(error.code, error.message, {
      recoverability: error.recoverability,
      providerName: error.providerName,
      providerModel: error.providerModel,
      providerTaskId: error.providerTaskId,
      details: { ...(error.details ?? {}), requestOutcomeUnknown: true },
      status: error.status,
      retryAfterMs: error.retryAfterMs,
      messageKey: error.messageKey,
      cause: error,
    });
  }

  private async executeOnce<T>(
    url: string,
    method: string,
    config: HttpRequestConfig,
    timeoutMs: number,
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = (): void => controller.abort();
    config.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      let response: Response;
      try {
        const init: RequestInit = {
          method,
          signal: controller.signal,
        };
        if (config.headers !== undefined) init.headers = config.headers;
        if (config.body !== undefined) init.body = config.body;
        response = await this.fetchImpl(url, init);
      } catch (rawError) {
        if (timedOut) {
          throw new ProviderError(
            ErrorCode.TIMEOUT,
            `Request timed out after ${timeoutMs}ms (${method} ${url})`,
            {
              recoverability: 'recoverable',
              providerName: config.providerName,
              providerModel: config.providerModel,
              cause: rawError,
            },
          );
        }
        if (config.signal?.aborted) {
          throw new ProviderError(ErrorCode.CANCELLED, 'Request canceled by caller', {
            recoverability: 'terminal',
            providerName: config.providerName,
            providerModel: config.providerModel,
            cause: rawError,
          });
        }
        throw new ProviderError(
          ErrorCode.NETWORK_ERROR,
          `Network request failed (${method} ${url}): ${errorMessage(rawError)}`,
          {
            recoverability: 'recoverable',
            providerName: config.providerName,
            providerModel: config.providerModel,
            cause: rawError,
          },
        );
      }

      if (!response.ok) {
        let bodyText = '';
        try {
          bodyText = await response.text();
        } catch {
          bodyText = '';
        }
        const detail = extractHttpDetail(bodyText);
        const prefix = config.providerName ? `${config.providerName} ` : '';
        const message = `${prefix}HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
        const retryAfterHeader = response.headers?.get?.('retry-after');
        const retryAfterMs = parseRetryAfter(retryAfterHeader, this.nowFn());
        throw errorFromHttpStatus({
          status: response.status,
          message,
          providerName: config.providerName,
          providerModel: config.providerModel,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          details: {
            status: response.status,
            method,
            url,
            ...(detail ? { bodyPreview: detail } : {}),
          },
          messageKey: `HTTP_${response.status}`,
        });
      }

      try {
        const readOptions = {
          providerName: config.providerName ?? 'unknown',
          ...(config.providerModel !== undefined ? { providerModel: config.providerModel } : {}),
          ...(config.expectation !== undefined ? { expectation: config.expectation } : {}),
          ...(config.structureHint !== undefined ? { structureHint: config.structureHint } : {}),
        };
        const readPromise = readUpstreamJson<T>(response, readOptions);
        const abortPromise = new Promise<never>((_resolve, reject) => {
          const rejectAbort = (): void => {
            if (timedOut) {
              reject(
                new ProviderError(
                  ErrorCode.TIMEOUT,
                  `Request timed out after ${timeoutMs}ms (${method} ${url})`,
                  {
                    recoverability: 'recoverable',
                    providerName: config.providerName,
                    providerModel: config.providerModel,
                  },
                ),
              );
            } else {
              reject(
                new ProviderError(ErrorCode.CANCELLED, 'Request canceled by caller', {
                  recoverability: 'terminal',
                  providerName: config.providerName,
                  providerModel: config.providerModel,
                }),
              );
            }
          };
          if (controller.signal.aborted) {
            rejectAbort();
            return;
          }
          controller.signal.addEventListener('abort', rejectAbort, { once: true });
        });
        // Ensure a losing read never surfaces as an unhandled rejection.
        readPromise.catch(() => undefined);
        return await Promise.race([readPromise, abortPromise]);
      } catch (rawError) {
        if (isUpstreamResponseError(rawError)) throw rawError;
        if (isProviderError(rawError)) throw rawError;
        if (timedOut) {
          throw new ProviderError(
            ErrorCode.TIMEOUT,
            `Request timed out after ${timeoutMs}ms (${method} ${url})`,
            {
              recoverability: 'recoverable',
              providerName: config.providerName,
              providerModel: config.providerModel,
              cause: rawError,
            },
          );
        }
        if (config.signal?.aborted) {
          throw new ProviderError(ErrorCode.CANCELLED, 'Request canceled by caller', {
            recoverability: 'terminal',
            providerName: config.providerName,
            providerModel: config.providerModel,
            cause: rawError,
          });
        }
        throw rawError;
      }
    } finally {
      clearTimeout(timer);
      config.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
