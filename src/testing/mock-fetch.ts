import type { FetchLike } from '../core/http';

export interface MockFetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal?: AbortSignal;
  redirect?: RequestRedirect;
}

export interface MockFetchResponse {
  status?: number;
  /** Object bodies are JSON-encoded; strings are sent as-is. */
  body?: unknown;
  headers?: Record<string, string>;
  /** Shorthand for the `content-type` header. */
  contentType?: string;
  /** Simulate a network failure instead of returning a response. */
  throwError?: Error | string;
  /** Optional artificial latency in milliseconds. */
  delayMs?: number;
}

export type MockFetchHandler = (
  call: MockFetchCall,
  index: number,
) => MockFetchResponse | Promise<MockFetchResponse>;

export type MockFetch = FetchLike & {
  calls: MockFetchCall[];
  reset(): void;
  setResponses(responses: MockFetchResponse[]): void;
};

function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value, key) => {
      result[key.toLowerCase()] = value;
    });
    return result;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      const [key, value] = entry;
      if (key !== undefined && value !== undefined) result[key.toLowerCase()] = value;
    }
    return result;
  }
  for (const [key, value] of Object.entries(headers)) {
    result[key.toLowerCase()] = String(value);
  }
  return result;
}

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function toUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
  return (input as Request).url;
}

/**
 * Creates an injectable `fetch` double that records calls and returns queued or
 * handler-produced responses. Uses real `Response` objects so parsing code runs unchanged.
 */
export function createMockFetch(input: MockFetchHandler | MockFetchResponse[]): MockFetch {
  const calls: MockFetchCall[] = [];
  let responses: MockFetchResponse[] | null = Array.isArray(input) ? [...input] : null;
  let initial = Array.isArray(input) ? [...input] : null;
  const handler = typeof input === 'function' ? input : null;

  const mock = (async (fetchInput: string | URL | Request, init: RequestInit = {}) => {
    const call: MockFetchCall = {
      url: toUrl(fetchInput),
      method: init.method ?? 'GET',
      headers: normalizeHeaders(init.headers),
      body: init.body,
      ...(init.signal ? { signal: init.signal } : {}),
      ...(init.redirect ? { redirect: init.redirect } : {}),
    };
    calls.push(call);
    const index = calls.length - 1;

    if (init.signal?.aborted) throw abortError();

    let responseSpec: MockFetchResponse;
    if (handler) {
      responseSpec = await handler(call, index);
    } else {
      const queue = responses ?? [];
      responseSpec = queue.length > 1 ? (queue.shift() as MockFetchResponse) : (queue[0] ?? {});
    }

    if (responseSpec.throwError !== undefined) {
      throw typeof responseSpec.throwError === 'string'
        ? new Error(responseSpec.throwError)
        : responseSpec.throwError;
    }

    if (responseSpec.delayMs && responseSpec.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, responseSpec.delayMs));
    }

    const status = responseSpec.status ?? 200;
    const headers = new Headers(responseSpec.headers);
    if (responseSpec.contentType && !headers.has('content-type')) {
      headers.set('content-type', responseSpec.contentType);
    }

    let bodyInit: BodyInit | null = null;
    if (status !== 204 && status !== 205 && status !== 304 && responseSpec.body !== undefined) {
      const body = responseSpec.body;
      if (typeof body === 'string') {
        bodyInit = body;
      } else if (
        (typeof Blob !== 'undefined' && body instanceof Blob) ||
        body instanceof ArrayBuffer ||
        ArrayBuffer.isView(body)
      ) {
        bodyInit = body as BodyInit;
      } else {
        bodyInit = JSON.stringify(body);
        if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      }
    }

    return new Response(bodyInit, { status, headers });
  }) as MockFetch;

  mock.calls = calls;
  mock.reset = () => {
    calls.length = 0;
    responses = initial ? [...initial] : null;
  };
  mock.setResponses = (next: MockFetchResponse[]) => {
    responses = [...next];
    initial = [...next];
  };
  return mock;
}
