import { describe, expect, it } from 'vitest';
import {
  AgnesProvider,
  ErrorCode,
  LlmUpstreamResponseError,
  ProviderError,
  ProviderTaskType,
  type AgnesProviderOptions,
  type FetchLike,
  type ProviderTask,
} from '../../src/index';
import { createMockFetch } from '../../src/testing/index';
import { createCredentials, providerOptions } from '../helpers';
import { ERROR_CONTRACT_CASES, hangingFetch } from '../provider-error-cases';

function createProvider(mock: FetchLike | undefined, extra: Partial<AgnesProviderOptions> = {}) {
  return new AgnesProvider(
    providerOptions({
      ...(mock ? { fetch: mock } : {}),
      timeoutMs: 20,
      requestTimeoutMs: 20,
      ...extra,
    }),
  );
}

const imageTask: ProviderTask = {
  id: 'agnes-img-1',
  type: ProviderTaskType.IMAGE_GENERATION,
  model: 'agnes-image',
  input: { prompt: 'A watercolor lighthouse', n: 2, size: '1024x1024' },
};

const videoTask: ProviderTask = {
  id: 'agnes-vid-1',
  type: ProviderTaskType.VIDEO_GENERATION,
  model: 'agnes-video',
  input: { prompt: 'Waves at dusk', duration: 6, size: '1280x720' },
};

describe('AgnesProvider: process', () => {
  it('generates images with extra_body.image from the first reference', async () => {
    const mock = createMockFetch([
      { body: { data: [{ url: 'https://agnes.example/out-1.png' }, { url: 'https://agnes.example/out-2.png' }] } },
    ]);
    const result = await createProvider(mock).process(
      {
        ...imageTask,
        input: {
          prompt: 'A watercolor lighthouse',
          n: 2,
          imageUrl: ' https://cdn/ref-1.png ',
          imageUrls: ['https://cdn/ref-2.png'],
        },
      },
      { providerModel: 'agnes-image' },
    );

    expect(result.output?.images).toEqual([
      { url: 'https://agnes.example/out-1.png', size: undefined },
      { url: 'https://agnes.example/out-2.png', size: undefined },
    ]);
    expect(mock.calls[0]).toMatchObject({
      url: 'https://agnes.example/images/generations',
      method: 'POST',
      headers: {
        authorization: 'Bearer agnes-key',
        'content-type': 'application/json',
      },
    });
    expect(JSON.parse(String(mock.calls[0]?.body))).toEqual({
      model: 'agnes-image',
      prompt: 'A watercolor lighthouse',
      n: 2,
      size: '1024x1024',
      extra_body: { image: 'https://cdn/ref-1.png' },
    });
  });

  it('reads image URLs from output.data and validates empty image responses', async () => {
    const nested = createMockFetch([
      { body: { output: { data: [{ url: 'https://agnes.example/nested.png' }] } } },
    ]);
    const nestedResult = await createProvider(nested).process({
      ...imageTask,
      input: { prompt: 'lighthouse' },
    });
    expect(nestedResult.output?.images?.[0]?.url).toBe('https://agnes.example/nested.png');
    const body = JSON.parse(String(nested.calls[0]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ n: 1, size: '1024x1024' });
    expect(body.extra_body).toBeUndefined();

    const empty = createProvider(createMockFetch([{ body: { data: [] } }]), {
      retry: { maxRetries: 0 },
    });
    const emptyResult = await empty.process(imageTask);
    expect(emptyResult.output).toBeUndefined();
    expect(emptyResult.error).toMatchObject({
      code: ErrorCode.UPSTREAM_RESPONSE_INVALID,
      recoverability: 'terminal',
    });
  });

  it('creates video tasks and resolves task ids from nested or top-level payloads', async () => {
    const nested = createMockFetch([{ body: { data: { task_id: 'agnes-task-1' } } }]);
    const first = await createProvider(nested).process(
      {
        ...videoTask,
        input: {
          prompt: 'Waves at dusk',
          duration: 6,
          size: '1280x720',
          imageUrls: ['https://cdn/first.png'],
        },
      },
      { providerModel: 'agnes-video' },
    );
    expect(first.providerTaskId).toBe('agnes-task-1');
    expect(nested.calls[0]?.url).toBe('https://agnes.example/video/tasks');
    expect(JSON.parse(String(nested.calls[0]?.body))).toEqual({
      model: 'agnes-video',
      prompt: 'Waves at dusk',
      image_url: 'https://cdn/first.png',
      duration: 6,
      size: '1280x720',
    });

    const topLevel = createMockFetch([{ body: { taskId: 'agnes-task-2' } }]);
    const second = await createProvider(topLevel).process({
      ...videoTask,
      input: { prompt: 'No image' },
    });
    expect(second.providerTaskId).toBe('agnes-task-2');
    const body = JSON.parse(String(topLevel.calls[0]?.body)) as Record<string, unknown>;
    expect(body.image_url).toBeUndefined();
    expect(body.duration).toBeUndefined();
    expect(body.size).toBeUndefined();
  });

  it('reports missing task ids and unsupported tasks', async () => {
    const missing = await createProvider(createMockFetch([{ body: { data: {} } }]), {
      retry: { maxRetries: 0 },
    }).process(videoTask);
    expect(missing.providerTaskId).toBeUndefined();
    expect(missing.error).toMatchObject({ code: ErrorCode.UPSTREAM_RESPONSE_INVALID });

    const unsupported = await createProvider(createMockFetch([{ body: {} }])).process({
      id: 'agnes-tts',
      type: ProviderTaskType.TEXT_TO_SPEECH,
      model: 'agnes-tts',
      input: { prompt: 'hello' },
    });
    expect(unsupported.error).toMatchObject({
      code: ErrorCode.UNSUPPORTED_TASK,
      recoverability: 'terminal',
    });
  });

  it('returns PROVIDER_CREDENTIAL_MISSING without an API key', async () => {
    const provider = new AgnesProvider(
      providerOptions({ credentials: createCredentials({ agnes: { apiKey: '' } }) }),
    );
    const result = await provider.process(imageTask);
    expect(result.error).toMatchObject({
      code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
      recoverability: 'terminal',
      providerName: 'agnes',
    });
  });

  it('supports image-to-image through the same endpoint', async () => {
    const mock = createMockFetch([{ body: { data: [{ url: 'https://agnes.example/i2i.png' }] } }]);
    const result = await createProvider(mock).process({
      id: 'agnes-i2i',
      type: ProviderTaskType.IMAGE_TO_IMAGE,
      model: 'agnes-image',
      input: { prompt: 'Restyle', imageUrl: 'https://cdn/source.png' },
    });
    expect(result.output?.images?.[0]?.url).toBe('https://agnes.example/i2i.png');
  });
});

describe('AgnesProvider: queryStatus', () => {
  it('parses successful tasks from top-level, nested and output URLs', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ status: 'SUCCEEDED', output_url: 'https://agnes.example/top.mp4' }, 'https://agnes.example/top.mp4'],
      [{ data: { status: 'completed', video_url: 'https://agnes.example/data.mp4' } }, 'https://agnes.example/data.mp4'],
      [{ task_status: 'done', result_url: 'https://agnes.example/result.mp4' }, 'https://agnes.example/result.mp4'],
      [{ status: 'success', output: { output_url: 'https://agnes.example/nested.mp4' } }, 'https://agnes.example/nested.mp4'],
    ];
    for (const [body, url] of cases) {
      const mock = createMockFetch([{ body }]);
      const result = await createProvider(mock).queryStatus('remote-1', videoTask);
      expect(result.status).toBe('SUCCEEDED');
      expect(result.output?.video).toEqual({ url, duration: 6, size: '720p' });
      expect(mock.calls[0]?.url).toBe('https://agnes.example/video/tasks/remote-1');
    }
  });

  it('uses fallback duration/size and falls back to top-level URL when nested payload is empty', async () => {
    const mock = createMockFetch([
      { body: { data: { status: 'SUCCEEDED' }, output_url: 'https://agnes.example/fallback.mp4' } },
    ]);
    const result = await createProvider(mock).queryStatus('remote-2');
    expect(result.output?.video).toEqual({
      url: 'https://agnes.example/fallback.mp4',
      duration: 5,
      size: '720p',
    });
  });

  it.each([
    ['queued', 'PENDING'],
    ['pending', 'PENDING'],
    ['running', 'RUNNING'],
    ['processing', 'RUNNING'],
    ['in_progress', 'RUNNING'],
    ['some-new-state', 'RUNNING'],
  ] as const)('maps %s to %s without faking SUCCEEDED', async (upstream, expected) => {
    const mock = createMockFetch([{ body: { status: upstream } }]);
    const result = await createProvider(mock).queryStatus('remote-x', videoTask);
    expect(result.status).toBe(expected);
  });

  it('returns FAILED with mapped error metadata for failed tasks', async () => {
    const moderation = createMockFetch([
      { body: { status: 'failed', reason: 'sensitive content rejected by policy' } },
    ]);
    expect((await createProvider(moderation).queryStatus('r', videoTask)).error).toMatchObject({
      code: ErrorCode.CONTENT_REJECTED,
      recoverability: 'terminal',
    });

    const generic = createMockFetch([{ body: { data: { task_status: 'canceled' } } }]);
    const canceled = await createProvider(generic).queryStatus('r', videoTask);
    expect(canceled.status).toBe('FAILED');
    expect(canceled.error).toMatchObject({ code: ErrorCode.AGNES_ERROR, message: 'Agnes video generation failed' });
  });

  it('throws PROVIDER_INVALID_OUTPUT when success carries no video URL', async () => {
    const mock = createMockFetch([{ body: { status: 'SUCCEEDED' } }]);
    await expect(createProvider(mock).queryStatus('remote-empty', videoTask)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_INVALID_OUTPUT,
      recoverability: 'terminal',
    });
  });

  it('propagates HTTP failures instead of swallowing them as RUNNING', async () => {
    const mock = createMockFetch([
      { status: 503, body: { error: { message: 'upstream overloaded' } } },
      { status: 503, body: { error: { message: 'upstream overloaded' } } },
    ]);
    const provider = createProvider(mock, {
      retry: { maxRetries: 1, baseDelay: 0, maxDelay: 0, jitter: 0 },
    });
    const error = await provider.queryStatus('remote-503', videoTask).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      code: ErrorCode.PROVIDER_UNAVAILABLE,
      recoverability: 'recoverable',
    });
    expect(mock.calls).toHaveLength(2);
  });

  it('throws readable errors for HTML 200 and responses missing a status field', async () => {
    const html = createMockFetch([
      { status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html>landing</html>' },
    ]);
    const htmlError = await createProvider(html)
      .queryStatus('remote-html', videoTask)
      .catch((caught: unknown) => caught);
    expect(htmlError).toBeInstanceOf(LlmUpstreamResponseError);
    expect(htmlError).toMatchObject({ code: ErrorCode.UPSTREAM_RESPONSE_INVALID });
    expect((htmlError as Error).message).toContain('agnes');

    const noStatus = createMockFetch([{ body: { data: { id: 'x' } } }]);
    const shapeError = await createProvider(noStatus)
      .queryStatus('remote-nostatus', videoTask)
      .catch((caught: unknown) => caught);
    expect(shapeError).toBeInstanceOf(LlmUpstreamResponseError);
    expect(shapeError).toMatchObject({ code: ErrorCode.UPSTREAM_RESPONSE_INVALID });
    expect((shapeError as Error).message).toContain('missing status');
  });

  it('throws typed errors for 404 and never returns RUNNING', async () => {
    const mock = createMockFetch([{ status: 404, body: { error: { message: 'task missing' } } }]);
    await expect(createProvider(mock).queryStatus('remote-404', videoTask)).rejects.toMatchObject({
      code: ErrorCode.MODEL_NOT_FOUND,
      recoverability: 'terminal',
    });
  });
});

describe('AgnesProvider: cancel', () => {
  it('returns true for a successful DELETE and false on errors', async () => {
    const ok = createMockFetch([{ body: { ok: true } }]);
    expect(await createProvider(ok).cancel('remote-1', videoTask)).toBe(true);
    expect(ok.calls[0]).toMatchObject({
      method: 'DELETE',
      url: 'https://agnes.example/video/tasks/remote-1',
      headers: { authorization: 'Bearer agnes-key' },
    });

    const failing = createMockFetch([{ status: 404, body: {} }]);
    expect(await createProvider(failing).cancel('remote-404')).toBe(false);
  });
});

describe('AgnesProvider: error contract (10 classes)', () => {
  it.each(ERROR_CONTRACT_CASES)('$label -> $expectedCode ($expectedRecoverability)', async (testCase) => {
    const fetchImpl = testCase.timeout
      ? hangingFetch
      : createMockFetch([testCase.response ?? { body: {} }]);
    const provider = createProvider(fetchImpl, {
      retry: { maxRetries: testCase.timeout ? 0 : 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
    });
    const result = await provider.process(imageTask, { providerModel: 'agnes-image' });
    expect(result.error).toMatchObject({
      code: testCase.expectedCode,
      recoverability: testCase.expectedRecoverability,
      providerName: 'agnes',
    });
    expect(result.output).toBeUndefined();
    expect(result.providerTaskId).toBeUndefined();
  });
});
