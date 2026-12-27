import { describe, expect, it } from 'vitest';
import {
  ErrorCode,
  ProviderError,
  classifyUpstreamMessage,
  defaultRecoverability,
  errorFromHttpStatus,
  toProviderError,
  toProviderErrorInfo,
  upstreamFailure,
} from '../../src/core/errors';

describe('errors: classification and conversion', () => {
  it('defaultRecoverability marks transient codes recoverable and the rest terminal', () => {
    expect(defaultRecoverability(ErrorCode.QUOTA_EXCEEDED)).toBe('recoverable');
    expect(defaultRecoverability(ErrorCode.TIMEOUT)).toBe('recoverable');
    expect(defaultRecoverability(ErrorCode.PROVIDER_UNAVAILABLE)).toBe('recoverable');
    expect(defaultRecoverability(ErrorCode.NETWORK_ERROR)).toBe('recoverable');
    expect(defaultRecoverability(ErrorCode.CONTENT_REJECTED)).toBe('terminal');
    expect(defaultRecoverability(ErrorCode.MODEL_NOT_FOUND)).toBe('terminal');
    expect(defaultRecoverability(ErrorCode.INVALID_INPUT)).toBe('terminal');
    expect(defaultRecoverability('SOMETHING_CUSTOM')).toBe('terminal');
  });

  it('ProviderError keeps explicit options and serializes them with toInfo', () => {
    const cause = new Error('root');
    const error = new ProviderError(ErrorCode.ARK_ERROR, 'boom', {
      recoverability: 'recoverable',
      providerName: 'ark',
      providerModel: 'model-a',
      providerTaskId: 'task-1',
      details: { nested: true },
      status: 503,
      retryAfterMs: 1500,
      messageKey: 'SOME_KEY',
      cause,
    });
    expect(error.name).toBe('ProviderError');
    expect(error.cause).toBe(cause);
    expect(error.toInfo()).toEqual({
      code: ErrorCode.ARK_ERROR,
      message: 'boom',
      recoverability: 'recoverable',
      providerName: 'ark',
      providerModel: 'model-a',
      providerTaskId: 'task-1',
      details: { nested: true },
      status: 503,
      retryAfterMs: 1500,
      messageKey: 'SOME_KEY',
    });
  });

  it('ProviderError uses the default recoverability when none is given', () => {
    expect(new ProviderError(ErrorCode.TIMEOUT, 'slow').recoverability).toBe('recoverable');
    expect(new ProviderError(ErrorCode.INVALID_INPUT, 'bad').recoverability).toBe('terminal');
  });

  it.each([
    [400, ErrorCode.INVALID_INPUT, 'terminal'],
    [401, ErrorCode.AUTHENTICATION_FAILED, 'terminal'],
    [403, ErrorCode.PERMISSION_DENIED, 'terminal'],
    [404, ErrorCode.MODEL_NOT_FOUND, 'terminal'],
    [408, ErrorCode.TIMEOUT, 'recoverable'],
    [429, ErrorCode.QUOTA_EXCEEDED, 'recoverable'],
    [500, ErrorCode.PROVIDER_UNAVAILABLE, 'recoverable'],
    [503, ErrorCode.PROVIDER_UNAVAILABLE, 'recoverable'],
    [418, ErrorCode.HTTP_ERROR, 'terminal'],
  ] as const)('maps HTTP %i from status to %s (%s)', (status, code, recoverability) => {
    const error = errorFromHttpStatus({ status, message: 'upstream said no', providerName: 'ark' });
    expect(error.code).toBe(code);
    expect(error.recoverability).toBe(recoverability);
    expect(error.status).toBe(status);
    expect(error.providerName).toBe('ark');
  });

  it('message semantics override generic 4xx codes', () => {
    expect(
      errorFromHttpStatus({ status: 400, message: 'content policy violation' }),
    ).toMatchObject({ code: ErrorCode.CONTENT_REJECTED, recoverability: 'terminal' });
    expect(
      errorFromHttpStatus({ status: 400, message: 'No available channel for model x' }),
    ).toMatchObject({ code: ErrorCode.MODEL_CHANNEL_UNAVAILABLE, recoverability: 'recoverable' });
    expect(
      errorFromHttpStatus({ status: 400, message: 'insufficient quota' }),
    ).toMatchObject({ code: ErrorCode.QUOTA_EXCEEDED, recoverability: 'recoverable' });
    expect(
      errorFromHttpStatus({ status: 500, message: 'request timed out' }),
    ).toMatchObject({ code: ErrorCode.TIMEOUT, recoverability: 'recoverable' });
  });

  it('missing message falls back to a status-based English message', () => {
    expect(errorFromHttpStatus({ status: 502 }).message).toBe(
      'Upstream request failed with HTTP 502',
    );
  });

  it('classifyUpstreamMessage handles every category and unknown text', () => {
    expect(classifyUpstreamMessage(undefined)).toBeNull();
    expect(classifyUpstreamMessage('all good')).toBeNull();
    expect(classifyUpstreamMessage('InputTextSensitiveContentDetected')).toEqual({
      code: ErrorCode.CONTENT_REJECTED,
      recoverability: 'terminal',
    });
    expect(classifyUpstreamMessage('No available channel for model x')).toEqual({
      code: ErrorCode.MODEL_CHANNEL_UNAVAILABLE,
      recoverability: 'recoverable',
    });
    expect(classifyUpstreamMessage('rate limit hit')).toEqual({
      code: ErrorCode.QUOTA_EXCEEDED,
      recoverability: 'recoverable',
    });
    expect(classifyUpstreamMessage('This operation was aborted')).toEqual({
      code: ErrorCode.TIMEOUT,
      recoverability: 'recoverable',
    });
    expect(classifyUpstreamMessage('HTTP 404: not found')).toEqual({
      code: ErrorCode.MODEL_NOT_FOUND,
      recoverability: 'terminal',
    });
  });

  it('toProviderError preserves existing ProviderError instances and enriches missing context', () => {
    const original = new ProviderError(ErrorCode.QUOTA_EXCEEDED, 'quota', {
      providerName: 'ark',
    });
    expect(toProviderError(original, { providerName: 'ark' })).toBe(original);

    const enrichedWithModel = toProviderError(original, { providerName: 'ark', providerModel: 'm' });
    expect(enrichedWithModel).not.toBe(original);
    expect(enrichedWithModel.providerModel).toBe('m');

    const anonymous = new ProviderError(ErrorCode.QUOTA_EXCEEDED, 'quota');
    const enriched = toProviderError(anonymous, { providerName: 'ark', providerModel: 'm' });
    expect(enriched).not.toBe(anonymous);
    expect(enriched.providerName).toBe('ark');
    expect(enriched.providerModel).toBe('m');
    expect(enriched.code).toBe(ErrorCode.QUOTA_EXCEEDED);
  });

  it('toProviderError classifies plain errors, network errors and fallbacks', () => {
    const classified = toProviderError(new Error('content policy blocked'));
    expect(classified.code).toBe(ErrorCode.CONTENT_REJECTED);

    const fallbackSuppressesClassification = toProviderError(new Error('content policy blocked'), {
      fallbackCode: ErrorCode.ARK_ERROR,
      providerName: 'ark',
    });
    expect(fallbackSuppressesClassification.code).toBe(ErrorCode.ARK_ERROR);
    expect(fallbackSuppressesClassification.recoverability).toBe('terminal');

    const network = toProviderError(new Error('fetch failed: ECONNRESET'), {
      fallbackCode: ErrorCode.ARK_ERROR,
    });
    expect(network.code).toBe(ErrorCode.NETWORK_ERROR);
    expect(network.recoverability).toBe('recoverable');

    const stringError = toProviderError('plain string', { fallbackCode: 'CUSTOM_CODE' });
    expect(stringError.code).toBe('CUSTOM_CODE');
    expect(stringError.message).toBe('plain string');

    expect(toProviderErrorInfo(new Error('oops')).code).toBe(ErrorCode.PROVIDER_ERROR);
  });

  it('upstreamFailure maps messages and applies fallbacks', () => {
    expect(upstreamFailure('sensitive content', { providerName: 'wanx' })).toMatchObject({
      code: ErrorCode.CONTENT_REJECTED,
      recoverability: 'terminal',
      providerName: 'wanx',
    });
    const fallback = upstreamFailure('something odd', {
      fallbackCode: ErrorCode.WANX_ERROR,
      providerTaskId: 'task-9',
    });
    expect(fallback).toMatchObject({
      code: ErrorCode.WANX_ERROR,
      recoverability: 'terminal',
      providerTaskId: 'task-9',
    });
  });
});
