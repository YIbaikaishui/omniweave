import { describe, expect, it } from 'vitest';
import {
  ArkProvider,
  ErrorCode,
  LlmUpstreamResponseError,
  type FetchLike,
  type ProviderRuntimeOptions,
  type ProviderTask,
  type TaskProcessResult,
} from '../../src/index';
import { createMockFetch } from '../../src/testing/index';
import { createCredentials, providerOptions } from '../helpers';
import { ERROR_CONTRACT_CASES, hangingFetch } from '../provider-error-cases';

const IMAGE_MODEL = 'doubao-seedream-test';
const VIDEO_MODEL = 'doubao-seedance-test';

const videoTask: ProviderTask = {
  id: 'task-video-1',
  type: 'VIDEO_GENERATION',
  model: VIDEO_MODEL,
  input: { prompt: 'An orange cat on a windowsill', duration: 4, resolution: '480p' },
};

const imageTask: ProviderTask = {
  id: 'task-image-1',
  type: 'IMAGE_GENERATION',
  model: IMAGE_MODEL,
  input: { prompt: 'A ceramic coffee cup', size: '1024x1024' },
};

function createProvider(
  fetchImpl: FetchLike | undefined,
  extra: Partial<ProviderRuntimeOptions> = {},
) {
  return new ArkProvider(
    providerOptions({
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      timeoutMs: 20,
      requestTimeoutMs: 20,
      ...extra,
    }),
  );
}

describe('ArkProvider: video task status parsing', () => {
  it('parses the Seedance content-object success shape', async () => {
    const mock = createMockFetch([
      {
        body: {
          id: 'cgt-1',
          model: VIDEO_MODEL,
          status: 'succeeded',
          content: { video_url: 'https://ark.example.com/out/clip.mp4?sig=1' },
          resolution: '720p',
          ratio: '9:16',
          duration: 4,
        },
      },
    ]);
    const result = await createProvider(mock).queryStatus('cgt-1', videoTask);

    expect(result.status).toBe('SUCCEEDED');
    expect(result.output?.video).toEqual({
      url: 'https://ark.example.com/out/clip.mp4?sig=1',
      duration: 4,
      size: '480p',
    });
    expect(mock.calls[0]).toMatchObject({
      url: 'https://ark.example.com/api/v3/contents/generations/tasks/cgt-1',
      method: 'GET',
      headers: { authorization: 'Bearer ark-key' },
    });
  });

  it('keeps supporting the legacy content-array shape', async () => {
    const mock = createMockFetch([
      {
        body: {
          status: 'succeeded',
          content: [{ type: 'video_url', video_url: { url: 'https://ark.example.com/legacy.mp4' } }],
        },
      },
    ]);
    const result = await createProvider(mock).queryStatus('cgt-2', videoTask);
    expect(result.status).toBe('SUCCEEDED');
    expect(result.output?.video?.url).toBe('https://ark.example.com/legacy.mp4');
  });

  it('keeps supporting nested video_url objects and output.video_url', async () => {
    const nested = createMockFetch([
      {
        body: {
          status: 'succeeded',
          content: [{ video_url: { url: 'https://ark.example.com/nested.mp4' } }],
        },
      },
    ]);
    expect((await createProvider(nested).queryStatus('a', videoTask)).output?.video?.url).toBe(
      'https://ark.example.com/nested.mp4',
    );

    const output = createMockFetch([
      { body: { status: 'succeeded', output: { video_url: 'https://ark.example.com/output.mp4' } } },
    ]);
    expect((await createProvider(output).queryStatus('b', videoTask)).output?.video?.url).toBe(
      'https://ark.example.com/output.mp4',
    );

    const flat = createMockFetch([
      { body: { status: 'succeeded', output: { url: 'https://ark.example.com/flat.mp4' } } },
    ]);
    expect((await createProvider(flat).queryStatus('c', videoTask)).output?.video?.url).toBe(
      'https://ark.example.com/flat.mp4',
    );

    const objectUrl = createMockFetch([
      { body: { status: 'succeeded', content: { url: 'https://ark.example.com/object-url.mp4' } } },
    ]);
    expect((await createProvider(objectUrl).queryStatus('d', videoTask)).output?.video?.url).toBe(
      'https://ark.example.com/object-url.mp4',
    );
  });

  it('throws PROVIDER_INVALID_OUTPUT when a successful task has no video URL', async () => {
    const mock = createMockFetch([{ body: { status: 'succeeded', content: {} } }]);
    await expect(createProvider(mock).queryStatus('cgt-4', videoTask)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_INVALID_OUTPUT,
      recoverability: 'terminal',
    });
    const provider = createProvider(createMockFetch([{ body: { status: 'succeeded' } }]));
    await expect(provider.queryStatus('cgt-5', videoTask)).rejects.toThrowError(/video_url/);
  });

  it('returns the provider failure message and maps audited content to CONTENT_REJECTED', async () => {
    const mock = createMockFetch([
      { body: { status: 'failed', error: { message: 'output video audited and blocked' } } },
    ]);
    const result = await createProvider(mock).queryStatus('cgt-5', videoTask);
    expect(result.status).toBe('FAILED');
    expect(result.error).toMatchObject({
      code: ErrorCode.CONTENT_REJECTED,
      recoverability: 'terminal',
      message: 'output video audited and blocked',
      providerName: 'ark',
      providerTaskId: 'cgt-5',
    });
  });

  it.each([
    ['queued', 'PENDING'],
    ['pending', 'PENDING'],
    ['running', 'RUNNING'],
    ['processing', 'RUNNING'],
    ['in_progress', 'RUNNING'],
    ['cancelled', 'CANCELED'],
    ['canceled', 'CANCELED'],
    ['unknown-state', 'RUNNING'],
  ] as const)('maps upstream status %s to %s', async (upstream, expected) => {
    const mock = createMockFetch([{ body: { status: upstream } }]);
    const result = await createProvider(mock).queryStatus('cgt-x', videoTask);
    expect(result.status).toBe(expected);
  });

  it('uses a fallback message when a failed task has no error text', async () => {
    const mock = createMockFetch([{ body: { status: 'failed' } }]);
    const result = await createProvider(mock).queryStatus('cgt-6', videoTask);
    expect(result.error?.message).toBe('Ark task failed');
  });

  it('propagates readable errors for HTML 200 and HTTP error statuses', async () => {
    const html = createMockFetch([{ status: 200, contentType: 'text/html', body: '<html>gateway</html>' }]);
    const error = await createProvider(html)
      .queryStatus('cgt-html', videoTask)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LlmUpstreamResponseError);
    expect(error).toMatchObject({ code: ErrorCode.UPSTREAM_RESPONSE_INVALID });

    const notFound = createMockFetch([{ status: 404, body: { message: 'task missing' } }]);
    await expect(createProvider(notFound).queryStatus('cgt-404', videoTask)).rejects.toMatchObject({
      code: ErrorCode.MODEL_NOT_FOUND,
      recoverability: 'terminal',
    });
  });
});

describe('ArkProvider: process', () => {
  it('generates images synchronously with watermark default true and reference images', async () => {
    const mock = createMockFetch([
      { body: { data: [{ url: 'https://ark.example.com/img-1.png' }, { url: 'https://ark.example.com/img-2.png' }] } },
    ]);
    const result = await createProvider(mock).process(
      {
        ...imageTask,
        input: {
          prompt: 'A ceramic cup',
          size: '1024x1024',
          imageUrl: 'https://cdn/ref-1.png',
          imageUrls: [' https://cdn/ref-2.png ', ''],
        },
      },
      { providerModel: IMAGE_MODEL },
    );

    expect(result.error).toBeUndefined();
    expect(result.output?.images).toEqual([
      { url: 'https://ark.example.com/img-1.png', size: '1024x1024' },
      { url: 'https://ark.example.com/img-2.png', size: '1024x1024' },
    ]);
    expect(mock.calls[0]).toMatchObject({
      url: 'https://ark.example.com/api/v3/images/generations',
      method: 'POST',
      headers: { authorization: 'Bearer ark-key', 'content-type': 'application/json' },
    });
    expect(JSON.parse(String(mock.calls[0]?.body))).toEqual({
      model: IMAGE_MODEL,
      prompt: 'A ceramic cup',
      response_format: 'url',
      size: '1024x1024',
      watermark: true,
      image_urls: ['https://cdn/ref-1.png', 'https://cdn/ref-2.png'],
    });
  });

  it('reads nested output.data[].url and honours watermark=false', async () => {
    const mock = createMockFetch([
      { body: { output: { data: [{ url: 'https://ark.example.com/nested.png' }] } } },
    ]);
    const result = await createProvider(mock).process({
      id: 'img-2',
      type: 'IMAGE_GENERATION',
      model: IMAGE_MODEL,
      input: { prompt: 'cup', watermark: false },
    });
    expect(result.output?.images?.[0]).toEqual({
      url: 'https://ark.example.com/nested.png',
      size: undefined,
    });
    const body = JSON.parse(String(mock.calls[0]?.body)) as Record<string, unknown>;
    expect(body.watermark).toBe(false);
    expect(body.size).toBe('1024x1024');
    expect(body.image_urls).toBeUndefined();
  });

  it('reports UPSTREAM_RESPONSE_INVALID when an image response has no URLs', async () => {
    const mock = createMockFetch([{ body: {} }]);
    const result = await createProvider(mock).process(imageTask);
    expect(result.output).toBeUndefined();
    expect(result.error).toMatchObject({
      code: ErrorCode.UPSTREAM_RESPONSE_INVALID,
      recoverability: 'terminal',
      providerName: 'ark',
    });
    expect(result.error?.message).toContain('HTTP 200');
  });

  it('creates video tasks with prompt flags and role-tagged multimodal content', async () => {
    const mock = createMockFetch([{ body: { id: 'cgt-new-1' } }]);
    const result = await createProvider(mock).process(
      {
        id: 'vid-create-1',
        type: 'VIDEO_GENERATION',
        model: VIDEO_MODEL,
        input: {
          prompt: 'Animate the scene',
          duration: 6,
          size: '1280*720',
          watermark: false,
          generateAudio: true,
          imageUrl: 'https://cdn/first.png',
          imageUrls: ['https://cdn/ref.png'],
          audioUrl: 'https://cdn/voice.mp3',
        },
      },
      { providerModel: VIDEO_MODEL },
    );

    expect(result.providerTaskId).toBe('cgt-new-1');
    expect(mock.calls[0]?.url).toBe('https://ark.example.com/api/v3/contents/generations/tasks');
    const body = JSON.parse(String(mock.calls[0]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: VIDEO_MODEL,
      ratio: '16:9',
      duration: 6,
      watermark: false,
      generate_audio: true,
    });
    expect(body.content).toEqual([
      { type: 'text', text: 'Animate the scene --dur 6 --ratio 16:9 --watermark false' },
      { type: 'image_url', image_url: { url: 'https://cdn/first.png' }, role: 'reference_image' },
      { type: 'image_url', image_url: { url: 'https://cdn/ref.png' }, role: 'reference_image' },
      { type: 'audio_url', audio_url: { url: 'https://cdn/voice.mp3' }, role: 'reference_audio' },
    ]);
  });

  it('supports first/last-frame video content and explicit aspectRatio/duration flags', async () => {
    const mock = createMockFetch([
      { body: { task_id: 'cgt-kf' } },
    ]);
    const result = await createProvider(mock).process({
      id: 'vid-kf',
      type: 'IMAGE_TO_VIDEO',
      model: VIDEO_MODEL,
      input: {
        prompt: 'Morph red into blue --dur 5 --ratio 9:16 --watermark true',
        imageUrl: 'https://cdn/first.png',
        lastFrameUrl: 'https://cdn/last.png',
        duration: 5,
        aspectRatio: '9:16',
      },
    });
    expect(result.providerTaskId).toBe('cgt-kf');
    const body = JSON.parse(String(mock.calls[0]?.body)) as Record<string, unknown>;
    expect(body.ratio).toBe('9:16');
    expect(body.content).toEqual([
      { type: 'text', text: 'Morph red into blue --dur 5 --ratio 9:16 --watermark true' },
      { type: 'image_url', image_url: { url: 'https://cdn/first.png' }, role: 'first_frame' },
      { type: 'image_url', image_url: { url: 'https://cdn/last.png' }, role: 'last_frame' },
    ]);
  });

  it('maps size to aspect ratio and emits a reference video part', async () => {
    const mock = createMockFetch([{ body: { id: 'cgt-video-ref' } }]);
    await createProvider(mock).process({
      id: 'vid-ref',
      type: 'VIDEO_TO_VIDEO',
      model: VIDEO_MODEL,
      input: { prompt: 'Restyle', size: '1080*1920', sourceVideoUrl: 'https://cdn/source.mp4' },
    });
    const body = JSON.parse(String(mock.calls[0]?.body)) as Record<string, unknown>;
    expect(body.ratio).toBe('9:16');
    expect(body.duration).toBeUndefined();
    expect(body.watermark).toBe(true);
    expect(body.content).toContainEqual({
      type: 'video_url',
      video_url: { url: 'https://cdn/source.mp4' },
      role: 'reference_video',
    });
  });

  it('fails with UPSTREAM_RESPONSE_INVALID when no task id is returned', async () => {
    const mock = createMockFetch([{ body: {} }]);
    const result = await createProvider(mock).process({
      id: 'vid-missing-id',
      type: 'VIDEO_GENERATION',
      model: VIDEO_MODEL,
      input: { prompt: 'cat' },
    });
    expect(result.error).toMatchObject({
      code: ErrorCode.UPSTREAM_RESPONSE_INVALID,
      recoverability: 'terminal',
    });
  });

  it('returns UNSUPPORTED_TASK and PROVIDER_CREDENTIAL_MISSING with typed errors', async () => {
    const provider = createProvider(createMockFetch([{ body: {} }]));
    const unsupported = await provider.process({
      id: 'tts-1',
      type: 'TEXT_TO_SPEECH',
      model: VIDEO_MODEL,
      input: { prompt: 'hello' },
    });
    expect(unsupported.error).toMatchObject({
      code: ErrorCode.UNSUPPORTED_TASK,
      recoverability: 'terminal',
    });

    const noKey = new ArkProvider(
      providerOptions({ credentials: createCredentials({ ark: { apiKey: '' } }) }),
    );
    const missing = await noKey.process(imageTask);
    expect(missing.error).toMatchObject({
      code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
      recoverability: 'terminal',
    });

    const blankModel = createProvider(createMockFetch([{ body: {} }]));
    const blank = await blankModel.process({ ...imageTask, model: '' });
    expect(blank.error).toMatchObject({ code: ErrorCode.INVALID_INPUT });
  });

  it('uses the providerName option in returned errors', async () => {
    const mock = createMockFetch([{ status: 500, body: { message: 'down' } }]);
    const result = await createProvider(mock, { retry: { maxRetries: 0 } }).process(imageTask, {
      providerName: 'custom-ark',
      providerModel: IMAGE_MODEL,
    });
    expect(result.error).toMatchObject({ providerName: 'custom-ark', providerModel: IMAGE_MODEL });
  });
});

describe('ArkProvider: cancel', () => {
  it('returns true on a successful DELETE and false when the request fails', async () => {
    const ok = createMockFetch([{ body: { deleted: true } }]);
    expect(await createProvider(ok).cancel('cgt-1', videoTask)).toBe(true);
    expect(ok.calls[0]).toMatchObject({
      method: 'DELETE',
      url: 'https://ark.example.com/api/v3/contents/generations/tasks/cgt-1',
    });

    const failing = createMockFetch([{ status: 404, body: { message: 'missing' } }]);
    expect(await createProvider(failing, { retry: { maxRetries: 0 } }).cancel('cgt-2')).toBe(false);
  });
});

describe('ArkProvider: error contract (10 classes)', () => {
  it.each(ERROR_CONTRACT_CASES)('$label -> $expectedCode ($expectedRecoverability)', async (testCase) => {
    const fetchImpl = testCase.timeout
      ? hangingFetch
      : createMockFetch([testCase.response ?? { body: {} }]);
    const provider = new ArkProvider(
      providerOptions({
        fetch: fetchImpl,
        timeoutMs: 15,
        requestTimeoutMs: 15,
        retry: { maxRetries: testCase.timeout ? 0 : 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
      }),
    );
    const result: TaskProcessResult = await provider.process(
      { ...imageTask, input: { prompt: 'cup' } },
      { providerModel: IMAGE_MODEL },
    );
    expect(result.error).toMatchObject({
      code: testCase.expectedCode,
      recoverability: testCase.expectedRecoverability,
      providerName: 'ark',
    });
    expect(result.error?.message.length).toBeGreaterThan(0);
    expect(result.output).toBeUndefined();
    expect(result.providerTaskId).toBeUndefined();
  });

  it('does not retry a 400 invalid request', async () => {
    const mock = createMockFetch([{ status: 400, body: { error: { message: 'bad payload' } } }]);
    const provider = createProvider(mock, { retry: { maxRetries: 3, baseDelay: 0, maxDelay: 0, jitter: 0 } });
    const result = await provider.process(imageTask);
    expect(result.error?.code).toBe(ErrorCode.INVALID_INPUT);
    expect(mock.calls).toHaveLength(1);
  });

  it.each(ERROR_CONTRACT_CASES)(
    'queryStatus: $label -> $expectedCode ($expectedRecoverability)',
    async (testCase) => {
      const fetchImpl = testCase.timeout
        ? hangingFetch
        : createMockFetch([testCase.response ?? { body: {} }]);
      const provider = new ArkProvider(
        providerOptions({
          fetch: fetchImpl,
          timeoutMs: 15,
          requestTimeoutMs: 15,
          retry: { maxRetries: testCase.timeout ? 0 : 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
        }),
      );
      await expect(provider.queryStatus('cgt-contract', videoTask)).rejects.toMatchObject({
        code: testCase.expectedCode,
        recoverability: testCase.expectedRecoverability,
        providerName: 'ark',
      });
    },
  );
});
