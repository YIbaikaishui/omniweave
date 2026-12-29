import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  ErrorCode,
  HttpClient,
  LlmUpstreamResponseError,
  ProviderError,
  computeBackoffDelay,
  defaultSleep,
  parseRetryAfter,
} from '../../src/index';
import { createMockFetch } from '../../src/testing/index';

function sleepSpy() {
  const delays: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    delays.push(ms);
  };
  return { delays, sleep };
}

describe('HttpClient: success and upstream validation', () => {
  it('returns parsed JSON and forwards method, headers and body', async () => {
    const mock = createMockFetch([{ body: { ok: true } }]);
    const client = new HttpClient({ fetch: mock, retry: { maxRetries: 0 } });

    const result = await client.requestJson<{ ok: boolean }>('https://api.example/v1/items', {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
      providerName: 'demo',
    });

    expect(result).toEqual({ ok: true });
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toMatchObject({
      url: 'https://api.example/v1/items',
      method: 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
  });

  it('uses globalThis.fetch lazily when no fetch option is injected', async () => {
    const mock = createMockFetch([{ body: { fromGlobal: true } }]);
    vi.stubGlobal('fetch', mock);
    const client = new HttpClient({ retry: { maxRetries: 0 } });
    expect(client.fetchImpl).toBe(mock);
    await expect(client.requestJson('https://api.example/x')).resolves.toEqual({
      fromGlobal: true,
    });
  });

  it('turns a 200 HTML landing page into a readable non-retried upstream error', async () => {
    const mock = createMockFetch([
      { status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html>gateway</html>' },
    ]);
    const sleep = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 3, baseDelay: 10, maxDelay: 20, jitter: 0 },
      sleep: sleep.sleep,
    });

    const error = await client
      .requestJson('https://upstream.example/v1/tasks', {
        providerName: 'wanx',
        providerModel: 'wan2.6-t2v',
        expectation: 'DashScope JSON',
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LlmUpstreamResponseError);
    const readable = error as LlmUpstreamResponseError;
    expect(readable.code).toBe(ErrorCode.UPSTREAM_RESPONSE_INVALID);
    expect(readable.recoverability).toBe('terminal');
    expect(readable.message).toContain('wanx');
    expect(readable.message).toContain('HTTP 200');
    expect(readable.message).toContain('content-type=text/html');
    expect(readable.message).toContain('first 80 bytes=');
    expect(readable.message).toContain('HTML');
    expect(readable.status).toBe(200);
    expect(readable.bodyPreview).toContain('<!doctype');
    expect(mock.calls).toHaveLength(1);
    expect(sleep.delays).toEqual([]);
  });

  it.each([
    ['empty body', ''],
    ['JSON null', 'null'],
    ['invalid JSON', '{not-json'],
    ['primitive JSON', '42'],
  ])('rejects %s without retrying', async (_label, rawBody) => {
    const mock = createMockFetch([{ body: rawBody, contentType: 'application/json' }]);
    const sleep = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 3, baseDelay: 5, maxDelay: 5, jitter: 0 },
      sleep: sleep.sleep,
    });
    const error = await client
      .requestJson('https://upstream.example/x', { providerName: 'llms-best' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LlmUpstreamResponseError);
    expect((error as ProviderError).code).toBe(ErrorCode.UPSTREAM_RESPONSE_INVALID);
    expect(mock.calls).toHaveLength(1);
    expect(sleep.delays).toEqual([]);
  });

  it('rejects when the response body stream fails', async () => {
    const brokenFetch = async (): Promise<Response> =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw new Error('stream broken');
        },
        url: '',
        redirected: false,
      }) as unknown as Response;
    const client = new HttpClient({ fetch: brokenFetch, retry: { maxRetries: 0 } });
    await expect(
      client.requestJson('https://upstream.example/x', { providerName: 'demo' }),
    ).rejects.toMatchObject({ code: ErrorCode.UPSTREAM_RESPONSE_INVALID });
  });
});

describe('HttpClient: retry policy', () => {
  it('retries 500 and then succeeds using exponential backoff', async () => {
    const mock = createMockFetch([
      { status: 500, body: { message: 'temporarily unavailable' } },
      { status: 200, body: { ok: true } },
    ]);
    const { delays, sleep } = sleepSpy();
    const retries: number[] = [];
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 3, baseDelay: 100, maxDelay: 1000, factor: 2, jitter: 0 },
      sleep,
      onRetry: (info) => retries.push(info.attempt),
    });
    const result = await client.requestJson<{ ok: boolean }>('https://api.example/x', {
      providerName: 'demo',
    });
    expect(result).toEqual({ ok: true });
    expect(mock.calls).toHaveLength(2);
    expect(delays).toEqual([100]);
    expect(retries).toEqual([1]);
  });

  it('retries 503 until attempts are exhausted, then throws PROVIDER_UNAVAILABLE', async () => {
    const mock = createMockFetch([
      { status: 503, body: { error: { message: 'overloaded' } } },
    ]);
    const { delays, sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 2, baseDelay: 10, maxDelay: 100, factor: 2, jitter: 0 },
      sleep,
    });
    const error = await client
      .requestJson('https://api.example/x', { providerName: 'ark', providerModel: 'm1' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      code: ErrorCode.PROVIDER_UNAVAILABLE,
      recoverability: 'recoverable',
      status: 503,
      providerName: 'ark',
      providerModel: 'm1',
    });
    expect(mock.calls).toHaveLength(3);
    expect(delays).toEqual([10, 20]);
  });

  it('retries 429 and respects Retry-After delta seconds', async () => {
    const mock = createMockFetch([
      { status: 429, headers: { 'retry-after': '2' }, body: { message: 'slow down' } },
      { status: 200, body: { ok: true } },
    ]);
    const { delays, sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 2, baseDelay: 50, maxDelay: 100, jitter: 0 },
      sleep,
    });
    await client.requestJson('https://api.example/x');
    expect(mock.calls).toHaveLength(2);
    expect(delays).toEqual([2000]);
  });

  it('retries 429 and respects an HTTP-date Retry-After header', async () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const mock = createMockFetch([
      {
        status: 429,
        headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:03 GMT' },
        body: { message: 'slow down' },
      },
      { status: 200, body: { ok: true } },
    ]);
    const { delays, sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 1, baseDelay: 50, maxDelay: 100, jitter: 0 },
      sleep,
      now: () => now,
    });
    await client.requestJson('https://api.example/x');
    expect(delays).toEqual([3000]);
  });

  it.each([
    [400, ErrorCode.INVALID_INPUT],
    [401, ErrorCode.AUTHENTICATION_FAILED],
    [403, ErrorCode.PERMISSION_DENIED],
    [404, ErrorCode.MODEL_NOT_FOUND],
  ] as const)('does not retry HTTP %i and maps it to %s', async (status, code) => {
    const mock = createMockFetch([
      { status, body: { error: { message: 'request rejected' } } },
      { status: 200, body: { shouldNotBeReached: true } },
    ]);
    const { delays, sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 3, baseDelay: 10, maxDelay: 100, jitter: 0 },
      sleep,
    });
    const error = await client
      .requestJson('https://api.example/x', { providerName: 'demo' })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code, status });
    expect(mock.calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it('supports opting a specific 4xx into retries through retryOn', async () => {
    const mock = createMockFetch([
      {
        status: 400,
        body: { error: { message: 'No available channel for model cheap' } },
      },
    ]);
    const { delays, sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
      sleep,
    });
    const error = await client
      .requestJson('https://api.example/x', {
        providerName: 'llms-best',
        retryOn: (candidate) => candidate.code === ErrorCode.MODEL_CHANNEL_UNAVAILABLE,
      })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: ErrorCode.MODEL_CHANNEL_UNAVAILABLE,
      recoverability: 'recoverable',
    });
    expect(mock.calls).toHaveLength(4);
    expect(delays).toEqual([0, 0, 0]);
  });

  it('retries POST submissions by default, so a transient 503 is resent', async () => {
    const mock = createMockFetch([
      { status: 503, body: { error: { message: 'overloaded' } } },
      { status: 503, body: { error: { message: 'overloaded' } } },
      { body: { id: 'task-1' } },
    ]);
    const { delays, sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 3, baseDelay: 10, maxDelay: 20, jitter: 0 },
      sleep,
    });

    await expect(
      client.requestJson('https://api.example/submit', { method: 'POST', providerName: 'ark' }),
    ).resolves.toEqual({ id: 'task-1' });
    expect(mock.calls).toHaveLength(3);
    expect(delays).toEqual([10, 20]);
  });

  it.each([500, 503, 408] as const)(
    'sends a POST %i once under idempotentOnly and marks the outcome unknown',
    async (status) => {
      const mock = createMockFetch([{ status, body: { error: { message: 'upstream failed' } } }]);
      const { delays, sleep } = sleepSpy();
      const client = new HttpClient({
        fetch: mock,
        retry: { maxRetries: 3, baseDelay: 10, maxDelay: 20, jitter: 0, idempotentOnly: true },
        sleep,
      });

      const error = await client
        .requestJson('https://api.example/submit', { method: 'POST', providerName: 'ark' })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ status, recoverability: 'recoverable' });
      expect((error as ProviderError).details).toMatchObject({ requestOutcomeUnknown: true });
      expect(mock.calls).toHaveLength(1);
      expect(delays).toEqual([]);
    },
  );

  it('still retries GET under idempotentOnly', async () => {
    const mock = createMockFetch([
      { status: 503, body: { error: { message: 'overloaded' } } },
      { body: { ok: true } },
    ]);
    const { sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 2, baseDelay: 0, maxDelay: 0, jitter: 0, idempotentOnly: true },
      sleep,
    });

    await expect(client.requestJson('https://api.example/status')).resolves.toEqual({ ok: true });
    expect(mock.calls).toHaveLength(2);
  });

  it('sends a POST timeout once under idempotentOnly and marks the outcome unknown', async () => {
    let attempts = 0;
    const hangingFetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      attempts += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    };
    const client = new HttpClient({
      fetch: hangingFetch,
      sleep: async () => undefined,
      retry: { maxRetries: 2, idempotentOnly: true },
    });

    const error = await client
      .requestJson('https://api.example/submit', {
        method: 'POST',
        timeout: 5,
        providerName: 'ark',
      })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: ErrorCode.TIMEOUT, recoverability: 'recoverable' });
    expect((error as ProviderError).details).toMatchObject({ requestOutcomeUnknown: true });
    expect(attempts).toBe(1);
  });

  it('sends a POST network failure once under idempotentOnly and marks the outcome unknown', async () => {
    const mock = createMockFetch([{ throwError: 'fetch failed' }]);
    const client = new HttpClient({
      fetch: mock,
      sleep: async () => undefined,
      retry: { maxRetries: 2, baseDelay: 0, maxDelay: 0, jitter: 0, idempotentOnly: true },
    });

    const error = await client
      .requestJson('https://api.example/submit', { method: 'POST', providerName: 'ark' })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: ErrorCode.NETWORK_ERROR, recoverability: 'recoverable' });
    expect((error as ProviderError).details).toMatchObject({ requestOutcomeUnknown: true });
    expect(mock.calls).toHaveLength(1);
  });

  it('keeps retrying and adds no marker when idempotentOnly is off', async () => {
    const mock = createMockFetch([{ throwError: 'fetch failed' }]);
    const { delays, sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 1, baseDelay: 0, maxDelay: 0, jitter: 0 },
      sleep,
    });

    const error = await client
      .requestJson('https://api.example/submit', { method: 'POST', providerName: 'ark' })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: ErrorCode.NETWORK_ERROR });
    expect((error as ProviderError).details?.requestOutcomeUnknown).toBeUndefined();
    expect(mock.calls).toHaveLength(2);
    expect(delays).toEqual([0]);
  });

  it('lets retryOn still opt a rejected POST into retries under idempotentOnly', async () => {
    const mock = createMockFetch([
      { status: 400, body: { error: { message: 'No available channel for model cheap' } } },
      { body: { ok: true } },
    ]);
    const { sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 1, baseDelay: 0, maxDelay: 0, jitter: 0, idempotentOnly: true },
      sleep,
    });

    await expect(
      client.requestJson('https://api.example/submit', {
        method: 'POST',
        providerName: 'llms-best',
        retryOn: (candidate) => candidate.code === ErrorCode.MODEL_CHANNEL_UNAVAILABLE,
      }),
    ).resolves.toEqual({ ok: true });
    expect(mock.calls).toHaveLength(2);
  });

  it('retries network failures and times out hanging requests', async () => {
    const mock = createMockFetch([
      { throwError: 'fetch failed' },
      { body: { recovered: true } },
    ]);
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 1, baseDelay: 0, maxDelay: 0, jitter: 0 },
      sleep: async () => undefined,
    });
    await expect(client.requestJson('https://api.example/x')).resolves.toEqual({
      recovered: true,
    });
    expect(mock.calls).toHaveLength(2);

    let attempts = 0;
    const hangingFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abort = new Error('The operation was aborted');
            abort.name = 'AbortError';
            reject(abort);
          });
        });
      }
      expect(typeof input === 'string' ? input : 'request').toBe('https://api.example/timeout');
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    };
    const timeoutClient = new HttpClient({
      fetch: hangingFetch,
      retry: { maxRetries: 1, baseDelay: 0, maxDelay: 0, jitter: 0 },
      sleep: async () => undefined,
    });
    await expect(
      timeoutClient.requestJson('https://api.example/timeout', {
        timeout: 5,
        providerName: 'slow',
      }),
    ).resolves.toEqual({ ok: true });
    expect(attempts).toBe(2);
  });

  it('throws TIMEOUT when a hanging request never recovers', async () => {
    const hangingFetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const client = new HttpClient({
      fetch: hangingFetch,
      retry: { maxRetries: 0 },
    });
    const started = Date.now();
    await expect(
      client.requestJson('https://api.example/timeout', { timeout: 10, providerName: 'slow' }),
    ).rejects.toMatchObject({
      code: ErrorCode.TIMEOUT,
      recoverability: 'recoverable',
      providerName: 'slow',
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('does not retry after the caller aborts, and honors a pre-aborted signal', async () => {
    const mock = createMockFetch([{ body: { ok: true } }]);
    const client = new HttpClient({ fetch: mock, retry: { maxRetries: 2 } });
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.requestJson('https://api.example/x', { signal: controller.signal }),
    ).rejects.toMatchObject({ code: ErrorCode.CANCELLED, recoverability: 'terminal' });
    expect(mock.calls).toHaveLength(0);

    const abortingFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        void input;
      });
    const live = new AbortController();
    const client2 = new HttpClient({ fetch: abortingFetch, retry: { maxRetries: 3 } });
    const pending = client2.requestJson('https://api.example/slow', { signal: live.signal });
    setTimeout(() => live.abort(), 5);
    await expect(pending).rejects.toMatchObject({ code: ErrorCode.CANCELLED });
  });

  it('treats an error thrown while reading a 2xx body after timeout as TIMEOUT', async () => {
    const slowBodyFetch = async (): Promise<Response> =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return '{}';
        },
        url: '',
        redirected: false,
      }) as unknown as Response;
    const client = new HttpClient({ fetch: slowBodyFetch, retry: { maxRetries: 0 } });
    await expect(
      client.requestJson('https://api.example/slow-body', { timeout: 5, providerName: 'demo' }),
    ).rejects.toMatchObject({ code: ErrorCode.TIMEOUT, recoverability: 'recoverable' });
  });
});

describe('HttpClient: foreign ProviderError copies', () => {
  // Simulates an error thrown by another copy of omniweave (ESM/CJS, main vs testing
  // entry, duplicate install) without importing dist.
  function foreignProviderError(fields: Record<string, unknown> = {}): Error {
    return Object.assign(new Error('primary tier is down'), {
      name: 'ProviderError',
      code: ErrorCode.PROVIDER_UNAVAILABLE,
      recoverability: 'recoverable',
      ...fields,
    });
  }

  it('retries a foreign recoverable error with its own code', async () => {
    const mock = createMockFetch([{ throwError: foreignProviderError() }, { body: { ok: true } }]);
    const { delays, sleep } = sleepSpy();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: 1, baseDelay: 15, maxDelay: 15, jitter: 0 },
      sleep,
    });

    await expect(
      client.requestJson('https://api.example/x', { providerName: 'demo' }),
    ).resolves.toEqual({ ok: true });
    expect(mock.calls).toHaveLength(2);
    expect(delays).toEqual([15]);
  });

  it('adopts a foreign ProviderError thrown by sleep and keeps its code', async () => {
    const foreign = foreignProviderError({ code: 'VENDOR_THROTTLED', recoverability: 'terminal' });
    const client = new HttpClient({
      fetch: createMockFetch([{ status: 503, body: {} }]),
      retry: { maxRetries: 1, baseDelay: 0, maxDelay: 0, jitter: 0 },
      sleep: async () => {
        throw foreign;
      },
    });

    const error = await client
      .requestJson('https://api.example/x', { providerName: 'demo', providerModel: 'm' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).not.toBe(foreign);
    expect(error).toMatchObject({
      code: 'VENDOR_THROTTLED',
      recoverability: 'terminal',
      providerName: 'demo',
      providerModel: 'm',
    });
  });
});

describe('HTTP helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('computeBackoffDelay applies jitter, caps at maxDelay and clamps bad random values', () => {
    const base = { baseDelay: 1000, maxDelay: 2500, factor: 2, jitter: 0.2 };
    expect(computeBackoffDelay(0, { ...base, jitter: 0 }, () => 0.5)).toBe(1000);
    expect(computeBackoffDelay(0, base, () => 0)).toBe(800);
    expect(computeBackoffDelay(0, base, () => 1)).toBe(1200);
    expect(computeBackoffDelay(0, base, () => -5)).toBe(800);
    expect(computeBackoffDelay(0, base, () => 99)).toBe(1200);
    expect(computeBackoffDelay(5, { ...base, jitter: 0 }, () => 0.5)).toBe(2500);
    expect(computeBackoffDelay(0, { baseDelay: 100, maxDelay: 100, jitter: 2 }, () => 1)).toBe(200);
  });

  it('parseRetryAfter handles seconds, dates, invalid values and blanks', () => {
    expect(parseRetryAfter(undefined, 0)).toBeUndefined();
    expect(parseRetryAfter('', 0)).toBeUndefined();
    expect(parseRetryAfter('   ', 0)).toBeUndefined();
    expect(parseRetryAfter('abc', 0)).toBeUndefined();
    expect(parseRetryAfter('1.5', 0)).toBe(1500);
    expect(parseRetryAfter('-3', 0)).toBeUndefined();
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:05 GMT', now)).toBe(5000);
  });

  it('defaultSleep resolves, rejects on abort and default timeout is 30 seconds', async () => {
    expect(DEFAULT_HTTP_TIMEOUT_MS).toBe(30_000);
    await expect(defaultSleep(0)).resolves.toBeUndefined();
    await expect(defaultSleep(1)).resolves.toBeUndefined();
    const controller = new AbortController();
    controller.abort();
    await expect(defaultSleep(50, controller.signal)).rejects.toMatchObject({
      code: ErrorCode.CANCELLED,
    });
    const live = new AbortController();
    const waiting = defaultSleep(500, live.signal);
    setTimeout(() => live.abort(), 5);
    await expect(waiting).rejects.toMatchObject({ code: ErrorCode.CANCELLED });
  });

  it('normalizes invalid retry values and handles abort during sleep', async () => {
    const mock = createMockFetch([{ status: 500, body: {} }]);
    const controller = new AbortController();
    const client = new HttpClient({
      fetch: mock,
      retry: { maxRetries: Number.NaN, baseDelay: -1, maxDelay: Number.NaN, factor: Number.NaN, jitter: Number.NaN },
      sleep: async () => {
        controller.abort();
      },
    });
    await expect(
      client.requestJson('https://api.example/x', { signal: controller.signal }),
    ).rejects.toMatchObject({ status: 500 });

    const retrying = new HttpClient({
      fetch: createMockFetch([{ status: 500, body: {} }]),
      retry: { maxRetries: 1, baseDelay: 0, maxDelay: 0, jitter: 0 },
      sleep: async () => {
        throw new Error('sleep exploded');
      },
    });
    await expect(retrying.requestJson('https://api.example/y')).rejects.toMatchObject({
      code: ErrorCode.CANCELLED,
    });
  });
});
