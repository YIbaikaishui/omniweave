import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LLMS_BEST_IMAGE_MODELS,
  DEFAULT_LLMS_BEST_SEEDANCE_MODELS,
  ErrorCode,
  JsonModelCatalog,
  LlmsBestProvider,
  LlmUpstreamResponseError,
  ProviderTaskType,
  isLlmsBestSeedanceModel,
  resolveLlmsBestSeedanceProviderModel,
  type FetchLike,
  type LlmsBestProviderOptions,
  type ProviderTask,
} from '../../src/index';
import { createMockFetch, type MockFetchResponse } from '../../src/testing/index';
import { createTestCatalog, providerOptions } from '../helpers';
import { ERROR_CONTRACT_CASES, hangingFetch } from '../provider-error-cases';

const SEEDANCE = 'seedance-2';
const CHEAP = 'seedance-2-cheap';

function createProvider(mock: FetchLike | undefined, extra: Partial<LlmsBestProviderOptions> = {}) {
  return new LlmsBestProvider(
    providerOptions({
      ...(mock ? { fetch: mock } : {}),
      catalog: createTestCatalog(),
      timeoutMs: 20,
      requestTimeoutMs: 20,
      ...extra,
    }),
  );
}

function formFields(body: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  if (body instanceof FormData) {
    for (const [key, value] of body.entries()) {
      fields[key] = typeof value === 'string' ? value : `${value.name}|${value.type}|${value.size}`;
    }
  }
  return fields;
}

const imageTask: ProviderTask = {
  id: 'task-image-1',
  type: ProviderTaskType.IMAGE_GENERATION,
  model: 'gpt-image-2',
  input: { prompt: 'A product poster shot from below', size: '1024x1024' },
};

const seedanceTask: ProviderTask = {
  id: 'task-video-1',
  type: ProviderTaskType.VIDEO_GENERATION,
  model: SEEDANCE,
  input: { prompt: 'Close-up of a character at night', duration: 5 },
};

describe('resolveLlmsBestSeedanceProviderModel', () => {
  const catalog = createTestCatalog();

  it('maps the base Seedance model to the requested provider model via the catalog', () => {
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, undefined, catalog)).toBe(
      `${SEEDANCE}-720p`,
    );
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, '1080p', catalog)).toBe(
      `${SEEDANCE}-1080p`,
    );
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, '720P', catalog)).toBe(
      `${SEEDANCE}-720p`,
    );
  });

  it('passes through concrete variants and the cheap model', () => {
    expect(resolveLlmsBestSeedanceProviderModel(`${SEEDANCE}-4k`)).toBe(`${SEEDANCE}-4k`);
    expect(resolveLlmsBestSeedanceProviderModel(CHEAP)).toBe(CHEAP);
    expect(isLlmsBestSeedanceModel('seedance-2-pro-720p')).toBe(true);
    expect(isLlmsBestSeedanceModel('unknown-model')).toBe(false);
    expect(isLlmsBestSeedanceModel(undefined)).toBe(false);
    expect(isLlmsBestSeedanceModel('whatever', new Set(['whatever']))).toBe(true);
  });

  it('appends the requested resolution when no catalog is supplied', () => {
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE)).toBe(`${SEEDANCE}-720p`);
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, '480p')).toBe(`${SEEDANCE}-480p`);
  });

  it('clamps unsupported resolutions to the nearest configured tier and warns', () => {
    const warnings: string[] = [];
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, '360p', catalog, (m) => warnings.push(m))).toBe(
      `${SEEDANCE}-480p`,
    );
    expect(warnings[0]).toContain('360p');
    expect(warnings[0]).toContain('clamped');

    const high = resolveLlmsBestSeedanceProviderModel(SEEDANCE, '2160p', catalog);
    expect(high).toBe(`${SEEDANCE}-4k`);
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, '8k', catalog)).toBe(`${SEEDANCE}-720p`);

    const exact = resolveLlmsBestSeedanceProviderModel(SEEDANCE, '720p', catalog, () => {
      throw new Error('should not warn for exact match');
    });
    expect(exact).toBe(`${SEEDANCE}-720p`);
  });

  it('falls back to the default tier or first option when heights cannot be parsed', () => {
    const weird = new JsonModelCatalog({
      models: [{ id: SEEDANCE, resolution_options: [{ value: 'standard', label: 'S', cost: 1 }] }],
    });
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, '480p', weird)).toBe(`${SEEDANCE}-standard`);

    const mixed = new JsonModelCatalog({
      models: [
        {
          id: SEEDANCE,
          resolution_options: [
            { value: 'hd', label: 'HD', cost: 1 },
            { value: '720p', label: '720P', cost: 2 },
            { value: '4k', label: '4K', cost: 3 },
          ],
        },
      ],
    });
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, 'auto', mixed)).toBe(`${SEEDANCE}-720p`);
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, '4k', mixed)).toBe(`${SEEDANCE}-4k`);

    const emptyOptions = new JsonModelCatalog({ models: [{ id: SEEDANCE, resolution_options: [] }] });
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, '540p', emptyOptions)).toBe(
      `${SEEDANCE}-540p`,
    );
  });

  it('clamps numeric resolutions against options whose heights are all unparseable', () => {
    const noHeights = new JsonModelCatalog({
      models: [{ id: SEEDANCE, resolution_options: [{ value: 'ultra', label: 'U', cost: 1 }] }],
    });
    expect(resolveLlmsBestSeedanceProviderModel(SEEDANCE, '1080p', noHeights)).toBe(
      `${SEEDANCE}-ultra`,
    );
  });
});

describe('LlmsBestProvider: image generation', () => {
  it('submits gpt-image-2 requests in the LLMS.BEST image format', async () => {
    const mock = createMockFetch([{ body: { data: [{ url: 'https://example.com/gpt-image-2.png' }] } }]);
    const result = await createProvider(mock).process(imageTask, { providerModel: 'gpt-image-2' });

    expect(result.output?.images?.[0]?.url).toBe('https://example.com/gpt-image-2.png');
    expect(mock.calls[0]).toMatchObject({
      url: 'https://api.llms.best/v1/images/generations',
      method: 'POST',
      headers: {
        authorization: 'Bearer llms-best-key',
        'content-type': 'application/json',
      },
    });
    expect(JSON.parse(String(mock.calls[0]?.body))).toEqual({
      model: 'gpt-image-2',
      prompt: 'A product poster shot from below',
      size: '1024x1024',
    });
  });

  it('includes reference image URLs and reads nested image output shapes', async () => {
    const mock = createMockFetch([
      { body: { data: [{ url: 'https://example.com/a.png' }] } },
      { body: { data: { output: [{ url: 'https://example.com/b.png' }] } } },
      { body: { data: { data: [{ url: 'https://example.com/c.png' }] } } },
      { body: { data: { output: [] } } },
    ]);
    const provider = createProvider(mock);
    const first = await provider.process({
      ...imageTask,
      type: ProviderTaskType.IMAGE_TO_IMAGE,
      input: { prompt: 'Remix', imageUrl: 'https://cdn/a.png', imageUrls: [' https://cdn/b.png ', ''] },
    });
    expect(first.output?.images?.[0]?.url).toBe('https://example.com/a.png');
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({
      image_urls: ['https://cdn/a.png', 'https://cdn/b.png'],
    });
    expect((await provider.process(imageTask)).output?.images?.[0]?.url).toBe(
      'https://example.com/b.png',
    );
    expect((await provider.process(imageTask)).output?.images?.[0]?.url).toBe(
      'https://example.com/c.png',
    );
    const emptyNested = await provider.process(imageTask);
    expect(emptyNested.output).toBeUndefined();
    expect(emptyNested.error?.code).toBe(ErrorCode.UPSTREAM_RESPONSE_INVALID);
  });

  it('treats {} image responses as readable errors instead of empty success', async () => {
    const result = await createProvider(createMockFetch([{ body: {} }]), {
      retry: { maxRetries: 0 },
    }).process({ ...imageTask, input: { prompt: 'Poster', size: '1024x1024' } });
    expect(result.output).toBeUndefined();
    expect(result.error).toMatchObject({
      code: ErrorCode.UPSTREAM_RESPONSE_INVALID,
      recoverability: 'terminal',
      providerName: 'llms-best',
    });
    expect(result.error?.message).toContain('HTTP 200');
    expect(result.error?.message).toContain('first 80 bytes=');
  });

  it('validates prompt, model family and task type compatibility', async () => {
    const provider = createProvider(createMockFetch([{ body: {} }]));
    expect((await provider.process({ ...imageTask, input: {} })).error).toMatchObject({
      code: ErrorCode.INVALID_INPUT,
    });
    expect(
      (await provider.process({ ...imageTask, model: 'not-a-model' }, { providerModel: 'not-a-model' }))
        .error,
    ).toMatchObject({ code: ErrorCode.INVALID_INPUT });
    expect(
      (await provider.process({ ...imageTask, type: ProviderTaskType.VIDEO_GENERATION })).error,
    ).toMatchObject({ code: ErrorCode.UNSUPPORTED_TASK });
    expect(
      (await provider.process({ ...seedanceTask, type: ProviderTaskType.IMAGE_GENERATION })).error,
    ).toMatchObject({ code: ErrorCode.UNSUPPORTED_TASK });
    expect(
      (
        await provider.process({
          ...seedanceTask,
          type: ProviderTaskType.TEXT_TO_SPEECH,
          model: 'veo3.1',
        })
      ).error,
    ).toMatchObject({ code: ErrorCode.UNSUPPORTED_TASK });
  });

  it('maps upstream error envelopes in 200 responses', async () => {
    const topLevelError = createMockFetch([{ body: { error: { message: 'quota exceeded' } } }]);
    expect((await createProvider(topLevelError).process(imageTask)).error).toMatchObject({
      code: ErrorCode.QUOTA_EXCEEDED,
      recoverability: 'recoverable',
    });

    const numericError = createMockFetch([{ body: { code: 401, message: 'bad key' } }]);
    expect((await createProvider(numericError).process(imageTask)).error).toMatchObject({
      code: ErrorCode.LLMS_BEST_ERROR,
      recoverability: 'terminal',
      message: 'bad key',
    });

    const numericErrorNoMessage = createMockFetch([{ body: { code: 500 } }]);
    expect((await createProvider(numericErrorNoMessage).process(imageTask)).error?.message).toContain(
      '500',
    );

    const stringError = createMockFetch([{ body: { code: 'FAIL', reason: 'upstream rejected' } }]);
    expect((await createProvider(stringError).process(imageTask)).error?.message).toBe(
      'upstream rejected',
    );

    const stringErrorNoMessage = createMockFetch([{ body: { code: 'FAIL' } }]);
    expect((await createProvider(stringErrorNoMessage).process(imageTask)).error?.message).toContain(
      'FAIL',
    );

    const topLevelErrorNoMessage = createMockFetch([{ body: { error: { code: 'E' }, code: 200 } }]);
    expect((await createProvider(topLevelErrorNoMessage).process(imageTask)).output).toBeUndefined();

    const numericSuccess = createMockFetch([{ body: { code: 200, data: [{ url: 'https://cdn/ok.png' }] } }]);
    expect((await createProvider(numericSuccess).process(imageTask)).output?.images).toHaveLength(1);

    const okString = createMockFetch([{ body: { code: 'ok', data: [{ url: 'https://cdn/ok2.png' }] } }]);
    expect((await createProvider(okString).process(imageTask)).output?.images).toHaveLength(1);
  });

  it('maps 200 channel-unavailable errors to a friendly recoverable error', async () => {
    const mock = createMockFetch([
      { body: { error: { message: 'No available channel for model gpt-image-2' } } },
    ]);
    const result = await createProvider(mock).process(imageTask);
    expect(result.error).toMatchObject({
      code: ErrorCode.MODEL_CHANNEL_UNAVAILABLE,
      recoverability: 'recoverable',
      providerModel: 'gpt-image-2',
    });
    expect(result.error?.message).toContain('image model channel');
    expect(result.error?.message).toContain('gpt-image-2');
  });

  it('honours custom model allow-lists and default image exports', async () => {
    expect([...DEFAULT_LLMS_BEST_IMAGE_MODELS]).toEqual([
      'gpt-image-2',
      'gpt-image-2.5-flare',
      'gpt-image-2.6',
    ]);
    expect(DEFAULT_LLMS_BEST_SEEDANCE_MODELS).toContain(SEEDANCE);
    const mock = createMockFetch([{ body: { data: [{ url: 'https://cdn/custom.png' }] } }]);
    const provider = createProvider(mock, {
      models: { image: ['my-image-model'] },
    });
    const result = await provider.process({ ...imageTask, model: 'my-image-model' });
    expect(result.output?.images?.[0]?.url).toBe('https://cdn/custom.png');
  });
});

describe('LlmsBestProvider: Seedance multipart tasks', () => {
  it('retries a 400 channel-unavailable response four times and never silently upgrades the model', async () => {
    const mock = createMockFetch([
      {
        status: 400,
        body: { error: { message: `No available channel for model ${CHEAP}` } },
      },
    ]);
    const provider = createProvider(mock, {
      retry: { maxRetries: 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
    });
    const result = await provider.process(
      {
        id: 'task-video-cheap',
        type: ProviderTaskType.VIDEO_GENERATION,
        model: CHEAP,
        input: { prompt: 'Close-up at night', duration: 5 },
      },
      { providerModel: CHEAP },
    );

    expect(result.error).toEqual(
      expect.objectContaining({
        code: 'MODEL_CHANNEL_UNAVAILABLE',
        recoverability: 'recoverable',
        providerModel: CHEAP,
      }),
    );
    expect(result.error?.message).toContain('video model channel');
    expect(mock.calls).toHaveLength(4);
    for (const call of mock.calls) {
      expect(formFields(call.body).model).toBe(CHEAP);
    }
  });

  it('submits a multipart Seedance task with ratio, clamped duration and remote asset uploads', async () => {
    const mock = createMockFetch((call) => {
      if (call.url === 'https://cdn/ref-1.png') {
        return { body: new Uint8Array([1, 2, 3]), contentType: 'image/png' };
      }
      if (call.url === 'https://cdn/ref-2.png') {
        return { body: new Uint8Array([4, 5]), contentType: 'image/png' };
      }
      if (call.url === 'https://cdn/ref.mp4') {
        return { body: new Uint8Array([6]), contentType: 'video/mp4' };
      }
      if (call.url === 'https://cdn/ref.mp3') {
        return { body: new Uint8Array([7]), contentType: 'audio/mpeg' };
      }
      return { body: { code: 'success', data: { task_id: 'seed-1' } } };
    });
    const result = await createProvider(mock).process(
      {
        id: 'seed-upload',
        type: ProviderTaskType.VIDEO_GENERATION,
        model: SEEDANCE,
        input: {
          prompt: 'Character close-up',
          duration: 2,
          resolution: '1080p',
          aspectRatio: '9:16',
          imageUrl: 'https://cdn/ref-1.png',
          imageUrls: ['https://cdn/ref-2.png'],
          videoUrl: 'https://cdn/ref.mp4',
          audioUrl: 'https://cdn/ref.mp3',
          negativePrompt: 'ignored',
        },
      },
      { providerModel: SEEDANCE },
    );

    expect(result.providerTaskId).toBe('seed-1');
    const submit = mock.calls.at(-1);
    expect(submit?.url).toBe('https://api.llms.best/v1/video/generations');
    expect(submit?.headers.authorization).toBe('Bearer llms-best-key');
    expect(submit?.headers['content-type']).toBeUndefined();
    expect(formFields(submit?.body)).toEqual({
      model: `${SEEDANCE}-1080p`,
      prompt: 'Character close-up',
      duration: '4',
      ratio: '9:16',
      image_1: 'ref-1.png|image/png|3',
      image_2: 'ref-2.png|image/png|2',
      video: 'ref.mp4|video/mp4|1',
      audio: 'ref.mp3|audio/mpeg|1',
    });
  });

  it('clamps long durations, defaults seeded ratio and uses cheap model ratio', async () => {
    const mock = createMockFetch([{ body: { task_id: 'seed-2' } }, { body: { task_id: 'seed-3' } }]);
    const provider = createProvider(mock);
    await provider.process(
      { ...seedanceTask, input: { prompt: 'x', duration: 30 } },
      { providerModel: SEEDANCE },
    );
    expect(formFields(mock.calls[0]?.body)).toMatchObject({
      model: `${SEEDANCE}-720p`,
      duration: '15',
      ratio: 'adaptive',
    });
    await provider.process(
      {
        id: 'cheap-task',
        type: ProviderTaskType.VIDEO_GENERATION,
        model: CHEAP,
        input: { prompt: 'x', size: '1920*1080' },
      },
      { providerModel: CHEAP },
    );
    expect(formFields(mock.calls[1]?.body)).toMatchObject({
      model: CHEAP,
      duration: '5',
      ratio: '16:9',
    });
  });

  it('validates prompt, reference count and model in Seedance multipart mode', async () => {
    const provider = createProvider(createMockFetch([{ body: {} }]));
    expect(
      (await provider.process({ ...seedanceTask, input: { prompt: '  ' } }, { providerModel: SEEDANCE }))
        .error,
    ).toMatchObject({ code: ErrorCode.INVALID_INPUT });
    expect(
      (await provider.process({ ...seedanceTask, model: '' }, { providerModel: '' })).error,
    ).toMatchObject({ code: ErrorCode.INVALID_INPUT, message: expect.stringContaining('model') });
    expect(
      (
        await provider.process(
          {
            ...seedanceTask,
            input: { prompt: 'x', imageUrls: ['1', '2', '3', '4'] },
          },
          { providerModel: SEEDANCE },
        )
      ).error,
    ).toMatchObject({ code: ErrorCode.INVALID_INPUT, message: expect.stringContaining('3 reference') });
  });

  it('accepts numeric response codes on task creation', async () => {
    const numeric = createMockFetch([{ body: { code: 200, taskId: 'seed-num' } }]);
    expect((await createProvider(numeric).process(seedanceTask)).providerTaskId).toBe('seed-num');
    const ok = createMockFetch([{ body: { code: '200', task_id: 'seed-str' } }]);
    expect((await createProvider(ok).process(seedanceTask)).providerTaskId).toBe('seed-str');
  });
});

describe('LlmsBestProvider: Seedance first/last-frame tasks', () => {
  const keyframeTask: ProviderTask = {
    id: 'task-keyframe-1',
    type: ProviderTaskType.IMAGE_TO_VIDEO,
    model: SEEDANCE,
    input: {
      prompt: 'Transition from red to blue',
      imageUrl: 'https://cdn/first.png',
      lastFrameUrl: 'https://cdn/last.png',
      duration: 5,
      resolution: '720p',
      aspectRatio: '16:9',
    },
  };

  it('uses the Ark-compatible endpoint with first_frame and last_frame roles', async () => {
    const mock = createMockFetch([
      { body: { code: 'success', data: { task_id: 'task_kf_1' } } },
    ]);
    const result = await createProvider(mock).process(keyframeTask, {
      providerModel: `${SEEDANCE}-pro-720p`,
    });

    expect(result.providerTaskId).toBe('task_kf_1');
    expect(mock.calls[0]).toMatchObject({
      url: 'https://api.llms.best/api/v3/contents/generations/tasks',
      method: 'POST',
      headers: {
        authorization: 'Bearer llms-best-key',
        'content-type': 'application/json',
      },
    });
    expect(JSON.parse(String(mock.calls[0]?.body))).toEqual({
      prompt: 'Transition from red to blue',
      model: `${SEEDANCE}-pro-720p`,
      content: [
        { type: 'text', text: 'Transition from red to blue' },
        { type: 'image_url', image_url: { url: 'https://cdn/first.png' }, role: 'first_frame' },
        { type: 'image_url', image_url: { url: 'https://cdn/last.png' }, role: 'last_frame' },
      ],
      ratio: '16:9',
      duration: 5,
      resolution: '720p',
      watermark: true,
    });
  });

  it('supports opt-in prompt reference translation and derives ratio/resolution from size', async () => {
    const mock = createMockFetch([{ body: { task_id: 'kf-2' } }]);
    await createProvider(mock).process({
      ...keyframeTask,
      input: {
        ...keyframeTask.input,
        prompt: 'Use @图片1 as the first frame',
        imageUrl: 'https://cdn/first.png',
        lastFrameUrl: 'https://cdn/last.png',
        aspectRatio: undefined,
        size: '1280*720',
        resolution: '4k',
        watermark: false,
        providerOptions: { llmsBest: { promptRefStyle: 'image' } },
      },
    });
    const body = JSON.parse(String(mock.calls[0]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      prompt: 'Use 图1 as the first frame',
      ratio: '16:9',
      resolution: '720p',
      watermark: false,
    });
    expect(body.content).toContainEqual({ type: 'text', text: 'Use 图1 as the first frame' });
  });

  it('falls back to size-derived ratio and default 16:9', async () => {
    const mock = createMockFetch([
      { body: { task_id: 'a' } },
      { body: { task_id: 'b' } },
      { body: { task_id: 'c' } },
    ]);
    const provider = createProvider(mock);
    const base = { ...keyframeTask, input: { ...keyframeTask.input, aspectRatio: undefined, resolution: undefined } };
    await provider.process({ ...base, input: { ...base.input, size: '1080*1920' } });
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({ ratio: '9:16', resolution: '1080p' });
    await provider.process({ ...base, input: { ...base.input, size: '1280*720' } });
    expect(JSON.parse(String(mock.calls[1]?.body))).toMatchObject({ ratio: '16:9', resolution: '720p' });
    await provider.process({ ...base, input: { ...base.input, size: undefined } });
    expect(JSON.parse(String(mock.calls[2]?.body))).toMatchObject({ ratio: '16:9', resolution: '720p' });
  });

  it('validates first/last-frame inputs', async () => {
    const provider = createProvider(createMockFetch([{ body: {} }]));
    const cases: ProviderTask[] = [
      { ...keyframeTask, model: '', input: { ...keyframeTask.input } },
      { ...keyframeTask, input: { ...keyframeTask.input, prompt: '' } },
      { ...keyframeTask, input: { ...keyframeTask.input, imageUrl: undefined } },
      { ...keyframeTask, input: { ...keyframeTask.input, imageUrls: ['https://cdn/extra.png'] } },
      { ...keyframeTask, input: { ...keyframeTask.input, videoUrl: 'https://cdn/ref.mp4' } },
      { ...keyframeTask, input: { ...keyframeTask.input, audioUrl: 'https://cdn/ref.mp3' } },
    ];
    for (const task of cases) {
      const result = await provider.process(task, { providerModel: task.model || undefined });
      expect(result.error).toMatchObject({ code: ErrorCode.INVALID_INPUT, recoverability: 'terminal' });
    }
  });

  it('polls the Ark-compatible task URL for keyframe tasks and parses nested data.data.video_url', async () => {
    const mock = createMockFetch([
      {
        body: {
          code: 'success',
          data: {
            status: 'SUCCESS',
            data: { status: 'completed', video_url: 'https://cdn/keyframe-out.mp4' },
          },
        },
      },
    ]);
    const provider = createProvider(mock);
    const status = await provider.queryStatus('task_kf_1', keyframeTask);

    expect(mock.calls[0]).toMatchObject({
      url: 'https://api.llms.best/api/v3/contents/generations/tasks/task_kf_1',
      method: 'GET',
    });
    expect(status.status).toBe('SUCCEEDED');
    expect(status.output?.video).toEqual({
      url: 'https://cdn/keyframe-out.mp4',
      duration: 5,
      size: '720p',
      providerName: 'llms-best',
      providerTaskId: 'task_kf_1',
    });
  });
});

describe('LlmsBestProvider: queryStatus routing and parsing', () => {
  it('polls /video/generations/{id} for Seedance and /videos/{id} for Veo and FaceTalk', async () => {
    const seedance = createMockFetch([
      {
        body: {
          code: 200,
          data: {
            status: 'succeeded',
            video_url: 'https://cdn/seed.mp4',
            duration: 6,
          },
        },
      },
    ]);
    const seedanceStatus = await createProvider(seedance, {
      catalog: new JsonModelCatalog({
        models: [{ id: SEEDANCE, resolutions: ['1080p', '720p'] }],
      }),
    }).queryStatus('remote-seed', { ...seedanceTask, model: `${SEEDANCE}-pro-720p`, input: { duration: 5, resolution: '720p' } });
    expect(seedance.calls[0]?.url).toBe('https://api.llms.best/v1/video/generations/remote-seed');
    expect(seedanceStatus.output?.video).toEqual({
      url: 'https://cdn/seed.mp4',
      duration: 6,
      size: '720p',
      providerName: 'llms-best',
      providerTaskId: 'remote-seed',
    });

    const veo = createMockFetch([
      { body: { data: { status: 'running' } } },
      { body: { data: { status: 'failed', reason: 'content policy violation' } } },
      { body: { data: { status: 'pending' } } },
      { body: { data: { status: 'in_progress' } } },
      { body: { data: { status: 'done', video_url: 'https://cdn/veo.mp4' } } },
      { body: { data: { status: 'canceled' } } },
    ]);
    const provider = createProvider(veo);
    const veoTask: ProviderTask = { id: 'v', type: ProviderTaskType.VIDEO_GENERATION, model: 'veo3.1', input: { prompt: 'x' } };
    expect((await provider.queryStatus('remote-veo', veoTask)).status).toBe('RUNNING');
    expect(veo.calls[0]?.url).toBe('https://api.llms.best/v1/videos/remote-veo');
    expect((await provider.queryStatus('remote-veo', veoTask)).error).toMatchObject({
      code: ErrorCode.CONTENT_REJECTED,
      recoverability: 'terminal',
    });
    expect((await provider.queryStatus('remote-veo', { ...veoTask, model: 'facetalk' })).status).toBe('PENDING');
    expect((await provider.queryStatus('remote-veo', veoTask)).status).toBe('RUNNING');
    const done = await provider.queryStatus('remote-veo', veoTask);
    expect(done.status).toBe('SUCCEEDED');
    expect(done.output?.video?.url).toBe('https://cdn/veo.mp4');
    expect((await provider.queryStatus('remote-veo', veoTask)).status).toBe('FAILED');
    expect(veo.calls[1]?.url).toBe('https://api.llms.best/v1/videos/remote-veo');
  });

  it('resolves output size from selected resolution, catalog, 4k suffix or 1080p default', async () => {
    const mock = createMockFetch(() => ({
      body: { status: 'succeeded', video_url: 'https://cdn/out.mp4' },
    }));
    const provider = createProvider(mock, {
      catalog: new JsonModelCatalog({
        models: [
          {
            id: `${SEEDANCE}-pro-720p`,
            resolutions: ['720p'],
          },
        ],
      }),
    });
    const base: ProviderTask = {
      id: 'v',
      type: ProviderTaskType.VIDEO_GENERATION,
      model: `${SEEDANCE}-pro-720p`,
      input: {},
    };
    expect((await provider.queryStatus('1', base)).output?.video?.size).toBe('720p');
    expect(
      (await provider.queryStatus('1', { ...base, model: 'veo3.1-4k' })).output?.video?.size,
    ).toBe('4k');
    expect(
      (await provider.queryStatus('1', { ...base, model: 'veo3.1-fast' })).output?.video?.size,
    ).toBe('1080p');
    expect((await provider.queryStatus('1', undefined)).output?.video?.size).toBe('1080p');
  });

  it('tries Seedance and then Videos endpoints when the task model family is unknown', async () => {
    const mock = createMockFetch((call) => {
      if (call.url.includes('/video/generations/')) {
        return { status: 404, body: { error: { message: 'not found' } } };
      }
      return { body: { data: { status: 'succeeded', video_url: 'https://cdn/unknown.mp4' } } };
    });
    const provider = createProvider(mock, { retry: { maxRetries: 0 } });
    const result = await provider.queryStatus('remote-unknown', {
      id: 'v',
      type: ProviderTaskType.VIDEO_GENERATION,
      model: 'mystery-model',
      input: {},
    });
    expect(result.status).toBe('SUCCEEDED');
    expect(mock.calls.map((call) => call.url)).toEqual([
      'https://api.llms.best/v1/video/generations/remote-unknown',
      'https://api.llms.best/v1/videos/remote-unknown',
    ]);
  });

  it('rejects SUCCEEDED without video_url and FAILED without a reason uses a default', async () => {
    const noUrl = createMockFetch([{ body: { status: 'SUCCEEDED' } }]);
    await expect(
      createProvider(noUrl).queryStatus('r', seedanceTask),
    ).rejects.toMatchObject({ code: ErrorCode.PROVIDER_INVALID_OUTPUT, recoverability: 'terminal' });

    const failed = createMockFetch([{ body: { data: { status: 'failed' } } }]);
    const result = await createProvider(failed).queryStatus('r', seedanceTask);
    expect(result.error).toMatchObject({
      code: ErrorCode.LLMS_BEST_ERROR,
      message: 'LLMS.BEST task failed',
      recoverability: 'terminal',
    });

    const nestedFailure = createMockFetch([
      { body: { data: { status: 'failed', output: { reason: 'timed out' } } } },
    ]);
    expect((await createProvider(nestedFailure).queryStatus('r', seedanceTask)).error?.message).toBe(
      'timed out',
    );

    const payloadFailure = createMockFetch([
      { body: { data: { status: 'failed', message: 'payload message' } } },
    ]);
    expect((await createProvider(payloadFailure).queryStatus('r', seedanceTask)).error?.message).toBe(
      'payload message',
    );
  });

  it('throws readable errors for HTML 200, null, {} and missing status', async () => {
    const cases: MockFetchResponse[] = [
      { status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html>gateway</html>' },
      { body: 'null', contentType: 'application/json' },
      { body: {} },
      { body: { data: { video_url: 'https://cdn/no-status.mp4' } } },
    ];
    for (const response of cases) {
      const error = await createProvider(createMockFetch([response]), {
        retry: { maxRetries: 0 },
      })
        .queryStatus('task_llms', seedanceTask)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LlmUpstreamResponseError);
      const readable = error as LlmUpstreamResponseError;
      expect(readable.name).toBe('LlmUpstreamResponseError');
      expect(readable.message).toContain('llms-best');
      expect(readable.message).toMatch(/HTTP 200/);
      expect(readable.message).toContain('content-type=');
      expect(readable.message).toContain('first 80 bytes=');
    }
  });
});

describe('LlmsBestProvider: Veo and FaceTalk', () => {
  it('creates Veo tasks as multipart with size mapping and upsample flag', async () => {
    const mock = createMockFetch((call) => {
      if (call.url === 'https://cdn/ref.png') {
        return { body: new Uint8Array([1, 2]), contentType: 'image/png' };
      }
      return { body: { task_id: 'veo-1' } };
    });
    const result = await createProvider(mock).process(
      {
        id: 'veo-task',
        type: ProviderTaskType.VIDEO_GENERATION,
        model: 'veo3.1',
        input: {
          prompt: 'Aerial shot of a coastline',
          aspectRatio: '9:16',
          negativePrompt: 'ignored',
          imageUrl: 'https://cdn/ref.png',
        },
      },
      { providerModel: 'veo3.1-4k' },
    );
    expect(result.providerTaskId).toBe('veo-1');
    const submit = mock.calls.at(-1);
    expect(submit?.url).toBe('https://api.llms.best/v1/videos');
    expect(formFields(submit?.body)).toEqual({
      model: 'veo3.1-4k',
      prompt: 'Aerial shot of a coastline',
      size: '9x16',
      enable_upsample: 'true',
      input_reference: 'ref.png|image/png|2',
    });
  });

  it('maps Veo sizes from size strings and defaults to 16x9', async () => {
    const mock = createMockFetch([{ body: { task_id: 'v' } }, { body: { task_id: 'v' } }, { body: { task_id: 'v' } }]);
    const provider = createProvider(mock);
    const base: ProviderTask = {
      id: 'v',
      type: ProviderTaskType.VIDEO_GENERATION,
      model: 'veo3.1',
      input: { prompt: 'x' },
    };
    await provider.process({ ...base, input: { prompt: 'x', size: '720*1280' } });
    expect(formFields(mock.calls[0]?.body).size).toBe('9x16');
    await provider.process({ ...base, input: { prompt: 'x', aspectRatio: '21:9' } });
    expect(formFields(mock.calls[1]?.body).size).toBe('16x9');
    await provider.process({ ...base, input: { prompt: 'x', aspectRatio: '3:4' } });
    expect(formFields(mock.calls[2]?.body).size).toBe('9x16');
  });

  it('uses a primary reference from imageUrls or videoUrl and validates Veo prompts', async () => {
    const mock = createMockFetch((call) => {
      if (call.url.startsWith('https://cdn/')) {
        return { body: new Uint8Array([1]), contentType: 'video/mp4' };
      }
      return { body: { task_id: 'veo-ref' } };
    });
    const provider = createProvider(mock);
    const ok = await provider.process({
      id: 'veo-video-ref',
      type: ProviderTaskType.VIDEO_GENERATION,
      model: 'veo3.1',
      input: { prompt: 'x', videoUrl: 'https://cdn/ref.mp4' },
    });
    expect(ok.providerTaskId).toBe('veo-ref');
    expect(formFields(mock.calls.at(-1)?.body).input_reference).toBe('ref.mp4|video/mp4|1');

    const noRef = createProvider(createMockFetch([{ body: { task_id: 'veo-noref' } }])).process({
      id: 'veo-gallery',
      type: ProviderTaskType.VIDEO_GENERATION,
      model: 'veo3.1',
      input: { prompt: 'x', imageUrls: ['https://cdn/gallery.png'] },
    }, { providerModel: 'veo3.1' });
    expect((await noRef).providerTaskId).toBe('veo-noref');

    expect((await provider.process({ ...imageTask, type: ProviderTaskType.VIDEO_GENERATION, model: 'veo3.1', input: {} })).error).toMatchObject({
      code: ErrorCode.INVALID_INPUT,
    });
    expect((await provider.process({ id: 'v', type: ProviderTaskType.VIDEO_GENERATION, model: '', input: { prompt: 'x' } }, { providerModel: '' })).error).toMatchObject({
      code: ErrorCode.INVALID_INPUT,
    });
  });

  it('creates FaceTalk tasks for audioUrl, audioId, use_voice and create_voice branches', async () => {
    const mock = createMockFetch([
      { body: { task_id: 'ft-1' } },
      { body: { task_id: 'ft-2' } },
      { body: { task_id: 'ft-3' } },
      { body: { task_id: 'ft-4' } },
      { body: { task_id: 'ft-5' } },
    ]);
    const provider = createProvider(mock);
    const base: ProviderTask = {
      id: 'ft',
      type: ProviderTaskType.IMAGE_TO_VIDEO,
      model: 'facetalk',
      input: { imageUrl: 'https://cdn/avatar.png' },
    };

    await provider.process({ ...base, input: { ...base.input, audioUrl: 'https://cdn/a.mp3' } });
    expect(JSON.parse(String(mock.calls[0]?.body))).toEqual({
      model: 'facetalk',
      avatar_url: 'https://cdn/avatar.png',
      audio_url: 'https://cdn/a.mp3',
    });

    await provider.process({
      ...base,
      input: {
        ...base.input,
        audioUrl: 'https://cdn/a.mp3',
        audioId: 'stored-id',
        providerOptions: { llmsBest: { audioId: 'stored-id' } },
      },
    });
    expect(JSON.parse(String(mock.calls[1]?.body))).toMatchObject({ audio_url: 'https://cdn/a.mp3' });

    await provider.process({
      ...base,
      input: { ...base.input, providerOptions: { llmsBest: { audioId: 'stored-id' } } },
    });
    expect(JSON.parse(String(mock.calls[2]?.body))).toMatchObject({ audio_id: 'stored-id' });

    await provider.process({
      ...base,
      input: {
        ...base.input,
        prompt: '你好，欢迎使用',
        providerOptions: { llmsBest: { voiceEngineId: 'engine-1' } },
      },
    });
    expect(JSON.parse(String(mock.calls[3]?.body))).toEqual({
      model: 'facetalk',
      avatar_url: 'https://cdn/avatar.png',
      use_voice: { voice_engine_id: 'engine-1', language: 'zh', text: '你好，欢迎使用' },
    });

    await provider.process({
      ...base,
      input: {
        ...base.input,
        prompt: 'Hello there',
        imageUrl: undefined,
        imageUrls: ['https://cdn/gallery-avatar.png'],
        providerOptions: { llmsBest: { language: 'en' } },
      },
    });
    expect(JSON.parse(String(mock.calls[4]?.body))).toEqual({
      model: 'facetalk',
      avatar_url: 'https://cdn/gallery-avatar.png',
      create_voice: { language: 'en', text: 'Hello there' },
    });
  });

  it('validates FaceTalk inputs', async () => {
    const provider = createProvider(createMockFetch([{ body: {} }]));
    const base: ProviderTask = {
      id: 'ft',
      type: ProviderTaskType.IMAGE_TO_VIDEO,
      model: 'facetalk',
      input: {},
    };
    for (const task of [
      { ...base, input: { prompt: 'hello' } },
      { ...base, input: { imageUrl: 'https://cdn/avatar.png' } },
      { ...base, model: '', input: { imageUrl: 'https://cdn/avatar.png', prompt: 'hi' } },
    ]) {
      const result = await provider.process(task, { providerModel: task.model || undefined });
      expect(result.error).toMatchObject({ code: ErrorCode.INVALID_INPUT, recoverability: 'terminal' });
    }
  });
});

describe('LlmsBestProvider: fetchRemoteFile protections', () => {
  const baseTask: ProviderTask = {
    id: 'veo-remote',
    type: ProviderTaskType.VIDEO_GENERATION,
    model: 'veo3.1',
    input: { prompt: 'x', imageUrl: 'https://cdn/ref.png' },
  };

  it('rejects invalid URLs, non-http protocols and private/loopback hosts', async () => {
    const fetchImpl = createMockFetch([{ body: new Uint8Array([1]), contentType: 'image/png' }]);
    const provider = createProvider(fetchImpl);
    for (const imageUrl of [
      'not a url',
      'ftp://cdn.example/ref.png',
      'http://localhost/ref.png',
      'http://localhost./ref.png',
      'http://127.0.0.1/ref.png',
      'http://2130706433/ref.png',
      'http://0x7f000001/ref.png',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.5/ref.png',
      'http://100.64.0.1/ref.png',
      'http://172.16.0.1/ref.png',
      'http://192.168.1.10/ref.png',
      'http://[::1]/ref.png',
      'http://[::ffff:127.0.0.1]/ref.png',
      'http://[::ffff:7f00:1]/ref.png',
      'http://[::ffff:a9fe:a9fe]/latest',
      'http://[0:0:0:0:0:ffff:127.0.0.1]/ref.png',
      'http://[::ffff:10.0.0.1]/ref.png',
      'http://[::ffff:100.64.0.1]/ref.png',
      'http://[::127.0.0.1]/ref.png',
      'http://metadata.localhost/ref.png',
    ]) {
      const result = await provider.process({ ...baseTask, input: { prompt: 'x', imageUrl } });
      expect(result.error).toMatchObject({
        code: ErrorCode.REMOTE_FILE_ERROR,
        recoverability: 'terminal',
      });
    }
    expect(fetchImpl.calls).toHaveLength(0);
  });

  it('does not block public domains that merely start with fc, fd or fe80', async () => {
    const fetchImpl = createMockFetch((call) => {
      if (call.method === 'GET') {
        return { body: new Uint8Array([1, 2]), contentType: 'image/png' };
      }
      return { body: { task_id: 'public-asset-ok' } };
    });
    const provider = createProvider(fetchImpl);

    for (const imageUrl of [
      'https://fcdn.example.com/a.png',
      'https://fc-assets.example/a.png',
      'https://fdn.example.com/a.png',
      'https://fe80.example.com/a.png',
      'http://[::ffff:8.8.8.8]/a.png',
    ]) {
      fetchImpl.reset();
      const result = await provider.process({ ...baseTask, input: { prompt: 'x', imageUrl } });
      expect(result.error).toBeUndefined();
      expect(result.providerTaskId).toBe('public-asset-ok');
      const assetCalls = fetchImpl.calls.filter((call) => call.method === 'GET');
      expect(assetCalls).toHaveLength(1);
      expect(assetCalls[0]?.redirect).toBe('manual');
    }
  });

  it('sends redirect: manual, follows a public absolute redirect and uses the final URL for filenames', async () => {
    const fetchImpl = createMockFetch((call) => {
      if (call.url === 'https://cdn.example/start.png') {
        return {
          status: 302,
          headers: { location: 'https://cdn.example/final/pic.png' },
          body: '',
        };
      }
      if (call.url === 'https://cdn.example/final/pic.png') {
        return { body: new Uint8Array([1, 2, 3]), contentType: 'image/png' };
      }
      return { body: { task_id: 'redirect-ok' } };
    });
    const result = await createProvider(fetchImpl).process({
      ...baseTask,
      input: { prompt: 'x', imageUrl: 'https://cdn.example/start.png' },
    });

    expect(result.providerTaskId).toBe('redirect-ok');
    const assetCalls = fetchImpl.calls.filter((call) => call.method === 'GET');
    expect(assetCalls.map((call) => call.url)).toEqual([
      'https://cdn.example/start.png',
      'https://cdn.example/final/pic.png',
    ]);
    expect(assetCalls.every((call) => call.redirect === 'manual')).toBe(true);
    expect(formFields(fetchImpl.calls.at(-1)?.body).input_reference).toBe('pic.png|image/png|3');
  });

  it('resolves relative redirect locations against the current URL', async () => {
    const fetchImpl = createMockFetch((call) => {
      if (call.url === 'https://cdn.example/assets/start') {
        return { status: 307, headers: { location: '../final/pic2.png' }, body: '' };
      }
      if (call.url === 'https://cdn.example/final/pic2.png') {
        return { body: new Uint8Array([1, 2]), contentType: 'image/png' };
      }
      return { body: { task_id: 'relative-redirect-ok' } };
    });
    const result = await createProvider(fetchImpl).process({
      ...baseTask,
      input: { prompt: 'x', imageUrl: 'https://cdn.example/assets/start' },
    });

    expect(result.providerTaskId).toBe('relative-redirect-ok');
    expect(fetchImpl.calls.filter((call) => call.method === 'GET').map((call) => call.url)).toEqual([
      'https://cdn.example/assets/start',
      'https://cdn.example/final/pic2.png',
    ]);
    expect(formFields(fetchImpl.calls.at(-1)?.body).input_reference).toBe('pic2.png|image/png|2');
  });

  it('re-validates every redirect hop and blocks private, mapped-IPv6 and non-HTTP targets', async () => {
    const cases: Array<{ routes: Record<string, string>; fetched: string[] }> = [
      {
        routes: { 'https://cdn.example/start.png': 'http://127.0.0.1/x' },
        fetched: ['https://cdn.example/start.png'],
      },
      {
        routes: { 'https://cdn.example/start.png': 'http://[::ffff:127.0.0.1]/x' },
        fetched: ['https://cdn.example/start.png'],
      },
      {
        routes: { 'https://cdn.example/start.png': 'http://[::ffff:7f00:1]/x' },
        fetched: ['https://cdn.example/start.png'],
      },
      {
        routes: { 'https://cdn.example/start.png': 'http://[::ffff:a9fe:a9fe]/latest' },
        fetched: ['https://cdn.example/start.png'],
      },
      {
        routes: { 'https://cdn.example/start.png': 'file:///etc/passwd' },
        fetched: ['https://cdn.example/start.png'],
      },
      {
        routes: {
          'https://cdn.example/start.png': 'https://cdn.example/step.png',
          'https://cdn.example/step.png': 'http://10.0.0.5/internal',
        },
        fetched: ['https://cdn.example/start.png', 'https://cdn.example/step.png'],
      },
    ];

    for (const testCase of cases) {
      const fetchImpl = createMockFetch((call) => {
        const location = testCase.routes[call.url];
        if (location) {
          return { status: 302, headers: { location }, body: '' };
        }
        return { body: new Uint8Array([1]), contentType: 'image/png' };
      });
      const result = await createProvider(fetchImpl).process({
        ...baseTask,
        input: { prompt: 'x', imageUrl: 'https://cdn.example/start.png' },
      });
      expect(result.error).toMatchObject({
        code: ErrorCode.REMOTE_FILE_ERROR,
        recoverability: 'terminal',
      });
      expect(
        fetchImpl.calls.filter((call) => call.method === 'GET').map((call) => call.url),
      ).toEqual(testCase.fetched);
    }
  });

  it('rejects redirects without a Location header', async () => {
    const fetchImpl = createMockFetch(() => ({ status: 302, body: '' }));
    const result = await createProvider(fetchImpl).process(baseTask);
    expect(result.error).toMatchObject({
      code: ErrorCode.REMOTE_FILE_ERROR,
      message: expect.stringContaining('Location'),
    });
    expect(fetchImpl.calls.filter((call) => call.method === 'GET')).toHaveLength(1);
  });

  it('allows five redirects but rejects a sixth', async () => {
    const makeRoutes = (): Record<string, string> => {
      const routes: Record<string, string> = {};
      for (let index = 0; index < 5; index += 1) {
        routes[`https://cdn.example/r/${index}`] = `/r/${index + 1}`;
      }
      return routes;
    };

    const five = createMockFetch((call) => {
      const location = makeRoutes()[call.url];
      if (location) return { status: 301, headers: { location }, body: '' };
      if (call.url === 'https://cdn.example/r/5') {
        return { body: new Uint8Array([1]), contentType: 'image/png' };
      }
      return { body: { task_id: 'five-redirects-ok' } };
    });
    const fiveResult = await createProvider(five).process({
      ...baseTask,
      input: { prompt: 'x', imageUrl: 'https://cdn.example/r/0' },
    });
    expect(fiveResult.providerTaskId).toBe('five-redirects-ok');
    expect(five.calls.filter((call) => call.method === 'GET')).toHaveLength(6);

    const sixRoutes = makeRoutes();
    sixRoutes['https://cdn.example/r/5'] = '/r/6';
    const six = createMockFetch((call) => {
      const location = sixRoutes[call.url];
      if (location) return { status: 308, headers: { location }, body: '' };
      return { body: new Uint8Array([1]), contentType: 'image/png' };
    });
    const sixResult = await createProvider(six).process({
      ...baseTask,
      input: { prompt: 'x', imageUrl: 'https://cdn.example/r/0' },
    });
    expect(sixResult.error).toMatchObject({
      code: ErrorCode.REMOTE_FILE_ERROR,
      message: expect.stringContaining('Too many redirects'),
    });
    expect(six.calls.filter((call) => call.method === 'GET')).toHaveLength(6);
  });

  it('allows private hosts when explicitly opted in', async () => {
    const fetchImpl = createMockFetch((call) => {
      if (call.url === 'http://127.0.0.1/ref.png') {
        return { body: new Uint8Array([9, 9]), contentType: 'image/png' };
      }
      return { body: { task_id: 'local-1' } };
    });
    const provider = createProvider(fetchImpl, { allowPrivateRemoteHosts: true });
    const result = await provider.process({
      ...baseTask,
      input: { prompt: 'x', imageUrl: 'http://127.0.0.1/ref.png' },
    });
    expect(result.providerTaskId).toBe('local-1');
  });

  it('maps remote HTTP errors, oversize content-length and oversize streams', async () => {
    const notFound = createProvider(
      createMockFetch((call) =>
        call.url === 'https://cdn/ref.png'
          ? { status: 404, body: 'missing' }
          : { body: { task_id: 'x' } },
      ),
    );
    expect((await notFound.process(baseTask)).error).toMatchObject({
      code: ErrorCode.REMOTE_FILE_ERROR,
      recoverability: 'terminal',
      status: 404,
    });

    const declaredTooLarge = createProvider(
      createMockFetch(() => ({
        headers: { 'content-length': '100', 'content-type': 'image/png' },
        body: new Uint8Array([1, 2, 3]),
      })),
      { maxRemoteFileBytes: 10 },
    );
    expect((await declaredTooLarge.process(baseTask)).error).toMatchObject({
      code: ErrorCode.REMOTE_FILE_ERROR,
      message: expect.stringContaining('10-byte limit'),
    });

    const streamTooLarge = createProvider(
      createMockFetch(() => ({
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(20),
      })),
      { maxRemoteFileBytes: 10 },
    );
    expect((await streamTooLarge.process(baseTask)).error).toMatchObject({
      code: ErrorCode.REMOTE_FILE_ERROR,
      message: expect.stringContaining('10-byte limit'),
    });
  });

  it('maps remote network failures to recoverable NETWORK_ERROR', async () => {
    const provider = createProvider(
      createMockFetch(() => ({ throwError: 'fetch failed: ECONNREFUSED' })),
    );
    const result = await provider.process(baseTask);
    expect(result.error).toMatchObject({
      code: ErrorCode.NETWORK_ERROR,
      recoverability: 'recoverable',
    });
  });

  it('builds filenames and content types from URL extensions and fallbacks', async () => {
    const fetchImpl = createMockFetch((call) => {
      if (call.url === 'https://cdn/ref') {
        return { body: new Uint8Array([1, 2]), contentType: 'image/png' };
      }
      return { body: { task_id: `ok-${fetchImpl.calls.length}` } };
    });
    const provider = createProvider(fetchImpl);
    const first = await provider.process({
      ...baseTask,
      input: { prompt: 'x', imageUrl: 'https://cdn/ref' },
    });
    expect(first.providerTaskId).toMatch(/^ok-/);
    expect(formFields(fetchImpl.calls.at(-1)?.body).input_reference).toBe(
      'input_reference.png|image/png|2',
    );

    const mock = createMockFetch((call) => {
      if (call.url === 'https://cdn/noext') {
        return { body: new Uint8Array([1]), contentType: '' };
      }
      return { body: { task_id: 'seed-file' } };
    });
    const seedance = createProvider(mock).process({
      id: 'seed-file',
      type: ProviderTaskType.VIDEO_GENERATION,
      model: SEEDANCE,
      input: { prompt: 'x', imageUrl: 'https://cdn/noext' },
    });
    expect((await seedance).providerTaskId).toBe('seed-file');
    expect(formFields(mock.calls.at(-1)?.body).image_1).toBe('image_1.jpg|image/jpeg|1');
  });
});

describe('LlmsBestProvider: error contract (10 classes)', () => {
  it.each(ERROR_CONTRACT_CASES)('$label -> $expectedCode ($expectedRecoverability)', async (testCase) => {
    const fetchImpl = testCase.timeout
      ? hangingFetch
      : createMockFetch([testCase.response ?? { body: {} }]);
    const provider = createProvider(fetchImpl, {
      retry: { maxRetries: testCase.timeout ? 0 : 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
    });
    const result = await provider.process(imageTask, { providerModel: 'gpt-image-2' });
    expect(result.error).toMatchObject({
      code: testCase.expectedCode,
      recoverability: testCase.expectedRecoverability,
      providerName: 'llms-best',
    });
    expect(result.output).toBeUndefined();
    expect(result.providerTaskId).toBeUndefined();
  });
});
