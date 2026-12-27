import { ErrorCode, type FetchLike } from '../src/index';
import type { MockFetchResponse } from '../src/testing/index';
import { HTML_BODY } from './helpers';

export interface ErrorContractCase {
  label: string;
  response?: MockFetchResponse;
  timeout?: boolean;
  expectedCode: string;
  expectedRecoverability: 'recoverable' | 'terminal';
}

/**
 * Ten input classes every bundled provider must handle with a stable code and
 * recoverability. Shared by the per-provider contract suites.
 */
export const ERROR_CONTRACT_CASES: ErrorContractCase[] = [
  {
    label: '400 invalid input',
    response: { status: 400, body: { error: { message: 'invalid request payload' } } },
    expectedCode: ErrorCode.INVALID_INPUT,
    expectedRecoverability: 'terminal',
  },
  {
    label: '401 unauthenticated',
    response: { status: 401, body: { error: { message: 'invalid api key' } } },
    expectedCode: ErrorCode.AUTHENTICATION_FAILED,
    expectedRecoverability: 'terminal',
  },
  {
    label: '403 forbidden',
    response: { status: 403, body: { error: { message: 'access denied' } } },
    expectedCode: ErrorCode.PERMISSION_DENIED,
    expectedRecoverability: 'terminal',
  },
  {
    label: '404 model missing',
    response: { status: 404, body: { error: { message: 'resource missing' } } },
    expectedCode: ErrorCode.MODEL_NOT_FOUND,
    expectedRecoverability: 'terminal',
  },
  {
    label: '429 rate limited',
    response: { status: 429, body: { error: { message: 'too many requests' } } },
    expectedCode: ErrorCode.QUOTA_EXCEEDED,
    expectedRecoverability: 'recoverable',
  },
  {
    label: '500 server error',
    response: { status: 500, body: { error: { message: 'internal error' } } },
    expectedCode: ErrorCode.PROVIDER_UNAVAILABLE,
    expectedRecoverability: 'recoverable',
  },
  {
    label: '503 overloaded',
    response: { status: 503, body: { error: { message: 'service overloaded' } } },
    expectedCode: ErrorCode.PROVIDER_UNAVAILABLE,
    expectedRecoverability: 'recoverable',
  },
  {
    label: 'timeout',
    timeout: true,
    expectedCode: ErrorCode.TIMEOUT,
    expectedRecoverability: 'recoverable',
  },
  {
    label: 'content moderation',
    response: {
      status: 400,
      body: { error: { message: 'sensitive content detected by safety review' } },
    },
    expectedCode: ErrorCode.CONTENT_REJECTED,
    expectedRecoverability: 'terminal',
  },
  {
    label: 'HTML 200 landing page',
    response: { status: 200, contentType: 'text/html; charset=utf-8', body: HTML_BODY },
    expectedCode: ErrorCode.UPSTREAM_RESPONSE_INVALID,
    expectedRecoverability: 'terminal',
  },
];

/** Fetch implementation that never resolves until its AbortSignal fires. */
export const hangingFetch: FetchLike = (_input, init) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    const abort = (): void => {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      reject(error);
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
