import { describe, expect, it } from 'vitest';
import { ErrorCode, ProviderError } from '../src/index';
import {
  createMockFetch,
  createMockProvider,
  toProviderErrorInfo,
  type MockFetchCall,
} from '../src/testing/index';

describe('createMockFetch', () => {
  it('returns queued responses in order and repeats the last one', async () => {
    const mock = createMockFetch([
      { status: 200, body: { step: 1 } },
      { status: 503, body: { message: 'retry' } },
    ]);
    const first = await mock('https://api.example/a');
    const second = await mock('https://api.example/b', { method: 'POST', body: 'payload' });
    const third = await mock('https://api.example/c');
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ step: 1 });
    expect(second.status).toBe(503);
    expect(third.status).toBe(503);
    expect(mock.calls).toHaveLength(3);
    expect(mock.calls[1]).toMatchObject({
      url: 'https://api.example/b',
      method: 'POST',
      body: 'payload',
    });
  });

  it('supports handlers, content types, raw binary bodies and 204 responses', async () => {
    const seen: MockFetchCall[] = [];
    const binary = new Uint8Array([1, 2, 3]);
    const mock = createMockFetch((call, index) => {
      seen.push(call);
      if (index === 0) return { body: '<html>hello</html>', contentType: 'text/html' };
      if (index === 1) return { body: binary, headers: { 'content-type': 'application/octet-stream' } };
      if (index === 2) return { status: 204 };
      return { body: JSON.stringify({ raw: true }), contentType: 'text/plain' };
    });

    const html = await mock('https://api.example/html');
    expect(html.headers.get('content-type')).toBe('text/html');
    expect(await html.text()).toBe('<html>hello</html>');

    const bin = await mock(new URL('https://api.example/bin'));
    expect(new Uint8Array(await bin.arrayBuffer())).toEqual(binary);

    const empty = await mock('https://api.example/empty');
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe('');

    const raw = await mock('https://api.example/raw');
    expect(raw.headers.get('content-type')).toBe('text/plain');
    expect(await raw.text()).toBe('{"raw":true}');
    expect(seen.map((call) => call.url)).toEqual([
      'https://api.example/html',
      'https://api.example/bin',
      'https://api.example/empty',
      'https://api.example/raw',
    ]);
  });

  it('normalizes header formats and records the abort signal', async () => {
    const mock = createMockFetch([{ body: { ok: true } }]);
    const controller = new AbortController();
    await mock('https://api.example/headers', {
      headers: new Headers({ 'X-Test': 'one' }),
      signal: controller.signal,
    });
    expect(mock.calls[0]?.headers).toEqual({ 'x-test': 'one' });
    expect(mock.calls[0]?.signal).toBe(controller.signal);

    await mock('https://api.example/array', { headers: [['X-Array', 'two']] });
    expect(mock.calls[1]?.headers).toEqual({ 'x-array': 'two' });

    await mock('https://api.example/record', { headers: { 'X-Record': 'three' } });
    expect(mock.calls[2]?.headers).toEqual({ 'x-record': 'three' });
  });

  it('supports thrown errors string and Error instances, delays, reset and setResponses', async () => {
    const mock = createMockFetch([
      { throwError: 'network down' },
      { body: { delayed: true }, delayMs: 1 },
    ]);
    await expect(mock('https://api.example/1')).rejects.toThrow('network down');
    expect(await (await mock('https://api.example/2')).json()).toEqual({ delayed: true });

    mock.reset();
    expect(mock.calls).toHaveLength(0);
    await expect(mock('https://api.example/again')).rejects.toThrow('network down');

    mock.setResponses([{ status: 201, body: { replaced: true } }]);
    const replaced = await mock('https://api.example/replaced');
    expect(replaced.status).toBe(201);
    expect(await replaced.json()).toEqual({ replaced: true });

    const custom = new Error('custom failure');
    const failing = createMockFetch([{ throwError: custom }]);
    await expect(failing('https://api.example/3')).rejects.toBe(custom);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const mock = createMockFetch([{ body: { never: true } }]);
    const controller = new AbortController();
    controller.abort();
    await expect(mock('https://api.example/aborted', { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('defaults to an empty 200 object for an empty queue entry', async () => {
    const mock = createMockFetch([{}]);
    const response = await mock('https://api.example/empty-spec');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });
});

describe('createMockProvider', () => {
  it('provides default synchronous and asynchronous behaviors and records calls', async () => {
    const provider = createMockProvider({ name: 'demo' });
    expect(provider.name).toBe('demo');

    const task = { id: 't1', type: 'IMAGE_GENERATION', model: 'm', input: { prompt: 'x' } } as const;
    const processed = await provider.process(task, { providerModel: 'm' });
    expect(processed.output?.images?.[0]?.url).toBe('https://mock.omniweave.dev/image.png');

    const status = await provider.queryStatus?.('remote-1', task);
    expect(status?.status).toBe('SUCCEEDED');
    expect(status?.output?.video?.url).toBe('https://mock.omniweave.dev/video.mp4');

    expect(await provider.cancel?.('remote-1', task)).toBe(true);
    expect(provider.calls.process).toHaveLength(1);
    expect(provider.calls.queryStatus).toHaveLength(1);
    expect(provider.calls.cancel).toHaveLength(1);
  });

  it('consumes sequences and repeats the last result', async () => {
    const provider = createMockProvider({
      processResults: [{ providerTaskId: 'a' }, { providerTaskId: 'b' }],
      statusSequence: [{ status: 'PENDING' }, { status: 'RUNNING' }, { status: 'SUCCEEDED' }],
    });
    const task = { id: 't', type: 'VIDEO_GENERATION', model: 'm', input: {} } as const;
    expect((await provider.process(task)).providerTaskId).toBe('a');
    expect((await provider.process(task)).providerTaskId).toBe('b');
    expect((await provider.process(task)).providerTaskId).toBe('b');

    expect((await provider.queryStatus?.('x'))?.status).toBe('PENDING');
    expect((await provider.queryStatus?.('x'))?.status).toBe('RUNNING');
    expect((await provider.queryStatus?.('x'))?.status).toBe('SUCCEEDED');
    expect((await provider.queryStatus?.('x'))?.status).toBe('SUCCEEDED');
  });

  it('supports custom handlers, cancel functions, latency and reset', async () => {
    const provider = createMockProvider({
      name: 'custom',
      onProcess: (task, options, index) => ({
        output: { images: [{ url: `https://cdn/${task.id}/${options?.providerModel}/${index}.png` }] },
      }),
      onQueryStatus: (id, _task, index) => ({
        status: 'RUNNING',
        error: { code: `E${index}`, message: id, recoverability: 'recoverable' },
      }),
      cancelResult: (id) => id === 'cancellable',
      latencyMs: 1,
    });
    const task = { id: 't9', type: 'IMAGE_GENERATION', model: 'm', input: {} } as const;
    const result = await provider.process(task, { providerModel: 'pm' });
    expect(result.output?.images?.[0]?.url).toBe('https://cdn/t9/pm/0.png');
    const status = await provider.queryStatus?.('remote', task);
    expect(status?.error).toMatchObject({ code: 'E0', message: 'remote', recoverability: 'recoverable' });
    expect(await provider.cancel?.('cancellable')).toBe(true);
    expect(await provider.cancel?.('other')).toBe(false);

    provider.reset();
    expect(provider.calls.process).toHaveLength(0);
    expect(provider.calls.queryStatus).toHaveLength(0);
    expect(provider.calls.cancel).toHaveLength(0);

    const falseCancel = createMockProvider({ cancelResult: false });
    expect(await falseCancel.cancel?.('x')).toBe(false);
  });

  it('reset rewinds queued sequences', async () => {
    const provider = createMockProvider({
      processResults: [{ providerTaskId: 'first' }, { providerTaskId: 'second' }],
      statusSequence: [{ status: 'PENDING' }, { status: 'SUCCEEDED' }],
    });
    const task = { id: 't', type: 'VIDEO_GENERATION', model: 'm', input: {} } as const;
    expect((await provider.process(task)).providerTaskId).toBe('first');
    provider.reset();
    expect((await provider.process(task)).providerTaskId).toBe('first');
    expect((await provider.queryStatus?.('x'))?.status).toBe('PENDING');
    provider.reset();
    expect((await provider.queryStatus?.('x'))?.status).toBe('PENDING');
  });
});

describe('toProviderErrorInfo re-export', () => {
  it('converts thrown errors for consumers of omniweave/testing', () => {
    expect(toProviderErrorInfo(new ProviderError(ErrorCode.TIMEOUT, 'slow'))).toMatchObject({
      code: ErrorCode.TIMEOUT,
      recoverability: 'recoverable',
    });
  });
});
