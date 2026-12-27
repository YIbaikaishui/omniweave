import type {
  ProviderErrorInfo,
  ProviderErrorRecoverability,
} from './types';

export const ErrorCode = {
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  CONTENT_REJECTED: 'CONTENT_REJECTED',
  TIMEOUT: 'TIMEOUT',
  MODEL_CHANNEL_UNAVAILABLE: 'MODEL_CHANNEL_UNAVAILABLE',
  PROVIDER_CREDENTIAL_MISSING: 'PROVIDER_CREDENTIAL_MISSING',
  AUTHENTICATION_FAILED: 'AUTHENTICATION_FAILED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  INVALID_INPUT: 'INVALID_INPUT',
  UNSUPPORTED_TASK: 'UNSUPPORTED_TASK',
  UNSUPPORTED_OPERATION: 'UNSUPPORTED_OPERATION',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  HTTP_ERROR: 'HTTP_ERROR',
  NETWORK_ERROR: 'NETWORK_ERROR',
  CANCELLED: 'CANCELLED',
  RETRY_LIMIT_EXCEEDED: 'RETRY_LIMIT_EXCEEDED',
  TASK_BUDGET_EXCEEDED: 'TASK_BUDGET_EXCEEDED',
  FAILED_REASON: 'FAILED_REASON',
  NO_AVAILABLE_PROVIDER: 'NO_AVAILABLE_PROVIDER',
  PROVIDER_NOT_REGISTERED: 'PROVIDER_NOT_REGISTERED',
  UPSTREAM_RESPONSE_INVALID: 'UPSTREAM_RESPONSE_INVALID',
  PROVIDER_INVALID_OUTPUT: 'PROVIDER_INVALID_OUTPUT',
  REMOTE_FILE_ERROR: 'REMOTE_FILE_ERROR',
  ARK_ERROR: 'ARK_ERROR',
  WANX_ERROR: 'WANX_ERROR',
  LLMS_BEST_ERROR: 'LLMS_BEST_ERROR',
  AGNES_ERROR: 'AGNES_ERROR',
  SENSENOVA_ERROR: 'SENSENOVA_ERROR',
  MINIMAX_ERROR: 'MINIMAX_ERROR',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ProviderErrorOptions {
  recoverability?: ProviderErrorRecoverability;
  providerName?: string;
  providerModel?: string;
  providerTaskId?: string | null;
  details?: Record<string, unknown> | null;
  status?: number;
  retryAfterMs?: number;
  messageKey?: string;
  cause?: unknown;
}

const RECOVERABLE_CODES: ReadonlySet<string> = new Set<string>([
  ErrorCode.QUOTA_EXCEEDED,
  ErrorCode.TIMEOUT,
  ErrorCode.MODEL_CHANNEL_UNAVAILABLE,
  ErrorCode.PROVIDER_UNAVAILABLE,
  ErrorCode.NETWORK_ERROR,
]);

/** Returns the default recoverability for an error code. */
export function defaultRecoverability(code: string): ProviderErrorRecoverability {
  return RECOVERABLE_CODES.has(code) ? 'recoverable' : 'terminal';
}

/**
 * Error type used across the core, HTTP layer and providers.
 *
 * `recoverability` tells {@link ProviderChain} whether another binding may be tried.
 */
export class ProviderError extends Error {
  readonly code: string;
  readonly recoverability: ProviderErrorRecoverability;
  readonly providerName?: string;
  readonly providerModel?: string;
  readonly providerTaskId?: string | null;
  readonly details?: Record<string, unknown> | null;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly messageKey?: string;

  constructor(code: string, message: string, options: ProviderErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProviderError';
    this.code = code;
    this.recoverability = options.recoverability ?? defaultRecoverability(code);
    if (options.providerName !== undefined) this.providerName = options.providerName;
    if (options.providerModel !== undefined) this.providerModel = options.providerModel;
    if (options.providerTaskId !== undefined) this.providerTaskId = options.providerTaskId;
    if (options.details !== undefined) this.details = options.details;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.messageKey !== undefined) this.messageKey = options.messageKey;
  }

  toInfo(): ProviderErrorInfo {
    const info: ProviderErrorInfo = {
      code: this.code,
      message: this.message,
      recoverability: this.recoverability,
    };
    if (this.providerName !== undefined) info.providerName = this.providerName;
    if (this.providerModel !== undefined) info.providerModel = this.providerModel;
    if (this.providerTaskId !== undefined) info.providerTaskId = this.providerTaskId;
    if (this.details !== undefined) info.details = this.details;
    if (this.status !== undefined) info.status = this.status;
    if (this.retryAfterMs !== undefined) info.retryAfterMs = this.retryAfterMs;
    if (this.messageKey !== undefined) info.messageKey = this.messageKey;
    return info;
  }
}

const MODERATION_PATTERN =
  /sensitive|content[\s_-]*policy|moderation|audited|unsafe|inspection|datainspection|审核|敏感|违规/i;
const CHANNEL_UNAVAILABLE_PATTERN =
  /no available channel for model|channel[\s_-]*(?:is[\s_-]*)?unavailable|model[\s_-]*channel[\s_-]*unavailable/i;
const QUOTA_PATTERN = /quota|rate[\s_-]*limit|insufficient[\s_-]*(?:quota|balance)|余额|额度|限流/i;
const TIMEOUT_PATTERN = /timeout|timed out|deadline exceeded|operation was aborted|超时/i;
const NOT_FOUND_PATTERN = /model[\s_-]*not[\s_-]*found|not found|does not exist|404/i;

export type MessageClassification = {
  code: ErrorCode;
  recoverability: ProviderErrorRecoverability;
} | null;

/**
 * Classifies upstream error text when there is no useful HTTP status, or when the
 * message carries a more specific meaning than the status code (for example a 400
 * that actually means "no channel available" or "content rejected").
 */
export function classifyUpstreamMessage(message: string | undefined): MessageClassification {
  if (!message) return null;
  if (MODERATION_PATTERN.test(message)) {
    return { code: ErrorCode.CONTENT_REJECTED, recoverability: 'terminal' };
  }
  if (CHANNEL_UNAVAILABLE_PATTERN.test(message)) {
    return { code: ErrorCode.MODEL_CHANNEL_UNAVAILABLE, recoverability: 'recoverable' };
  }
  if (QUOTA_PATTERN.test(message)) {
    return { code: ErrorCode.QUOTA_EXCEEDED, recoverability: 'recoverable' };
  }
  if (TIMEOUT_PATTERN.test(message)) {
    return { code: ErrorCode.TIMEOUT, recoverability: 'recoverable' };
  }
  if (NOT_FOUND_PATTERN.test(message)) {
    return { code: ErrorCode.MODEL_NOT_FOUND, recoverability: 'terminal' };
  }
  return null;
}

export interface StatusErrorOptions {
  providerName?: string;
  providerModel?: string;
  status: number;
  message?: string;
  retryAfterMs?: number;
  details?: Record<string, unknown> | null;
  messageKey?: string;
}

/** Maps an HTTP status (and optional upstream message) to a stable error code. */
export function errorFromHttpStatus(options: StatusErrorOptions): ProviderError {
  const { status, message, ...rest } = options;
  const fromMessage = classifyUpstreamMessage(message);

  let code: ErrorCode;
  let recoverability: ProviderErrorRecoverability;

  if (fromMessage && fromMessage.code !== ErrorCode.MODEL_NOT_FOUND) {
    code = fromMessage.code;
    recoverability = fromMessage.recoverability;
  } else {
    switch (status) {
      case 400:
      case 422:
        code = ErrorCode.INVALID_INPUT;
        recoverability = 'terminal';
        break;
      case 401:
        code = ErrorCode.AUTHENTICATION_FAILED;
        recoverability = 'terminal';
        break;
      case 403:
        code = ErrorCode.PERMISSION_DENIED;
        recoverability = 'terminal';
        break;
      case 404:
        code = ErrorCode.MODEL_NOT_FOUND;
        recoverability = 'terminal';
        break;
      case 408:
      case 504:
      case 524:
        code = ErrorCode.TIMEOUT;
        recoverability = 'recoverable';
        break;
      case 429:
        code = ErrorCode.QUOTA_EXCEEDED;
        recoverability = 'recoverable';
        break;
      default:
        if (status >= 500) {
          code = ErrorCode.PROVIDER_UNAVAILABLE;
          recoverability = 'recoverable';
        } else {
          code = ErrorCode.HTTP_ERROR;
          recoverability = 'terminal';
        }
    }
  }

  const finalMessage = message?.trim() || `Upstream request failed with HTTP ${status}`;
  return new ProviderError(code, finalMessage, {
    ...rest,
    recoverability,
    status,
  });
}

export interface NormalizeErrorContext {
  providerName?: string;
  providerModel?: string;
  fallbackCode?: string;
  fallbackRecoverability?: ProviderErrorRecoverability;
}

/** Converts any thrown value into a ProviderError, preserving ProviderError metadata. */
export function toProviderError(error: unknown, context: NormalizeErrorContext = {}): ProviderError {
  if (error instanceof ProviderError) {
    if (
      (context.providerName !== undefined && error.providerName === undefined) ||
      (context.providerModel !== undefined && error.providerModel === undefined)
    ) {
      return new ProviderError(error.code, error.message, {
        recoverability: error.recoverability,
        providerName: error.providerName ?? context.providerName,
        providerModel: error.providerModel ?? context.providerModel,
        providerTaskId: error.providerTaskId,
        details: error.details,
        status: error.status,
        retryAfterMs: error.retryAfterMs,
        messageKey: error.messageKey,
        cause: error,
      });
    }
    return error;
  }

  const message = error instanceof Error ? error.message : String(error);
  const classified = classifyUpstreamMessage(message);
  if (classified && context.fallbackCode === undefined) {
    return new ProviderError(classified.code, message, {
      recoverability: classified.recoverability,
      providerName: context.providerName,
      providerModel: context.providerModel,
      cause: error,
    });
  }

  const fallbackCode = context.fallbackCode ?? ErrorCode.PROVIDER_ERROR;
  const fallbackRecoverability =
    context.fallbackRecoverability ?? defaultRecoverability(fallbackCode);

  if (classified && fallbackCode === ErrorCode.PROVIDER_ERROR) {
    return new ProviderError(classified.code, message, {
      recoverability: classified.recoverability,
      providerName: context.providerName,
      providerModel: context.providerModel,
      cause: error,
    });
  }

  if (/fetch failed|econnrefused|econnreset|enotfound|socket hang up|network/i.test(message)) {
    return new ProviderError(ErrorCode.NETWORK_ERROR, message, {
      recoverability: 'recoverable',
      providerName: context.providerName,
      providerModel: context.providerModel,
      cause: error,
    });
  }

  return new ProviderError(fallbackCode, message, {
    recoverability: fallbackRecoverability,
    providerName: context.providerName,
    providerModel: context.providerModel,
    cause: error,
  });
}

export function toProviderErrorInfo(
  error: unknown,
  context: NormalizeErrorContext = {},
): ProviderErrorInfo {
  return toProviderError(error, context).toInfo();
}

/** Builds a thrown ProviderError from an upstream task failure message. */
export function upstreamFailure(
  message: string,
  context: NormalizeErrorContext & { providerTaskId?: string | null } = {},
): ProviderError {
  const classified = classifyUpstreamMessage(message);
  const code = classified?.code ?? context.fallbackCode ?? ErrorCode.PROVIDER_ERROR;
  const recoverability =
    classified?.recoverability ??
    context.fallbackRecoverability ??
    defaultRecoverability(code);
  return new ProviderError(code, message, {
    recoverability,
    providerName: context.providerName,
    providerModel: context.providerModel,
    providerTaskId: context.providerTaskId,
  });
}
