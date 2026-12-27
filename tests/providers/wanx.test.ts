import { describe, expect, it } from 'vitest';
import {
  ErrorCode,
  LlmUpstreamResponseError,
  ProviderTaskType,
  WanxProvider,
  type FetchLike,
  type ProviderTask,
  type WanxProviderOptions,
} from '../../src/index';
import { createMockFetch, type MockFetchResponse } from '../../src/testing/index';
import { providerOptions } from '../helpers';
import { ERROR_CONTRACT_CASES, hangingFetch } from '../provider-error-cases';

function createProvider(mock: FetchLike | undefined, extra: Partial<WanxProviderOptions> = {}) {
  return new WanxProvider(
    providerOptions({
      ...(mock ? { fetch: mock } : {}),
      timeoutMs: 20,
      requestTimeoutMs: 20,
      ...extra,
    }),
  );
}

const videoTask: ProviderTask = {
  id: 'task-video-1',
  type: ProviderTaskType.VIDEO_GENERATION,
  model: 'wan2.6-t2v',
  input: { prompt: 'An orange cat on a windowsill', duration: 5 },
};

const imageTask: ProviderTask = {
  id: 'task-image-1',
  type: ProviderTaskType.IMAGE_GENERATION,
  model: 'wan2.6-t2i',
  input: { prompt: 'A ceramic coffee cup' },
};

function taskStatusResponse(payload: Record<string, unknown>): MockFetchResponse {
  return { status: 200, contentType: 'application/json', body: payload };
}

describe('WanxProvider: video output duration', () => {
  it('uses the requested duration for video editing instead of upstream billing duration', async () => {
    const mock = createMockFetch([
      taskStatusResponse({
        request_id: 'req-edit',
        output: { task_status: 'SUCCEEDED', video_url: 'https://oss.example/clip.mp4' },
        usage: { duration: 16, size: '1280*720' },
      }),
    ]);
    const result = await createProvider(mock).queryStatus('task-edit', {
      id: 'task-edit',
      type: ProviderTaskType.VIDEO_TO_VIDEO,
      model: 'wan2.7',
      input: { duration: 8, aspectRatio: '9:16', sourceVideoUrl: 'https://oss.example/source.mp4' },
    });
    expect(result.status).toBe('SUCCEEDED');
    expect(result.output?.video).toEqual({
      url: 'https://oss.example/clip.mp4',
      duration: 8,
      size: '1280*720',
    });
  });

  it('applies the same rule to nested video_result shapes', async () => {
    const mock = createMockFetch([
      taskStatusResponse({
        request_id: 'req-edit-nested',
        output: {
          task_status: 'SUCCEEDED',
          video_result: {
            video_url: 'https://oss.example/clip-nested.mp4',
            duration: 16,
            size: '1280*720',
          },
        },
      }),
    ]);
    const result = await createProvider(mock).queryStatus('task-edit-nested', {
      id: 'task-edit-nested',
      type: ProviderTaskType.VIDEO_TO_VIDEO,
      model: 'wan2.7',
      input: { duration: 8, sourceVideoUrl: 'https://oss.example/source.mp4' },
    });
    expect(result.status).toBe('SUCCEEDED');
    expect(result.output?.video?.duration).toBe(8);
    expect(result.output?.video?.url).toBe('https://oss.example/clip-nested.mp4');
  });

  it('falls back to the upstream duration when editing input has no duration', async () => {
    const mock = createMockFetch([
      taskStatusResponse({
        request_id: 'req-edit-no-duration',
        output: { task_status: 'SUCCEEDED', video_url: 'https://oss.example/clip-no-duration.mp4' },
        usage: { duration: 12, size: '1280*720' },
      }),
    ]);
    const result = await createProvider(mock).queryStatus('task-edit-no-duration', {
      id: 'task-edit-no-duration',
      type: ProviderTaskType.VIDEO_TO_VIDEO,
      model: 'wan2.7',
      input: { sourceVideoUrl: 'https://oss.example/source.mp4' },
    });
    expect(result.output?.video?.duration).toBe(12);
  });

  it('uses upstream duration for non-editing video tasks', async () => {
    const mock = createMockFetch([
      taskStatusResponse({
        request_id: 'req-gen',
        output: { task_status: 'SUCCEEDED', video_url: 'https://oss.example/gen.mp4' },
        usage: { duration: 5, size: '1280*720' },
      }),
    ]);
    const result = await createProvider(mock).queryStatus('task-gen', {
      id: 'task-gen',
      type: ProviderTaskType.VIDEO_GENERATION,
      model: 'wan2.6-t2v',
      input: { prompt: 'An orange cat', duration: 8 },
    });
    expect(result.output?.video?.duration).toBe(5);
    expect(result.output?.video?.size).toBe('1280*720');
  });
});

describe('WanxProvider: queryStatus shapes and deep unpacking', () => {
  it('parses nested video_result and alias keys', async () => {
    for (const [output, url] of [
      [{ task_status: 'SUCCEEDED', video_result: { url: 'https://cdn/a.mp4', duration: 6, size: '640*480' } }, 'https://cdn/a.mp4'],
      [{ task_status: 'SUCCEEDED', video: { videoUrl: 'https://cdn/b.mp4' } }, 'https://cdn/b.mp4'],
      [{ task_status: 'SUCCEEDED', videoUrl: { video_url: 'https://cdn/c.mp4' } }, 'https://cdn/c.mp4'],
    ] as const) {
      const mock = createMockFetch([taskStatusResponse({ output })]);
      const result = await createProvider(mock).queryStatus('t', videoTask);
      expect(result.status).toBe('SUCCEEDED');
      expect(result.output?.video?.url).toBe(url);
    }
  });

  it('parses image outputs from choices and results arrays', async () => {
    const choices = createMockFetch([
      taskStatusResponse({
        output: {
          task_status: 'SUCCEEDED',
          choices: [
            {
              message: {
                role: 'assistant',
                content: [{ image: 'https://cdn/choice-1.png' }, { text: 'ignored' }],
              },
            },
          ],
        },
        usage: { size: '1024*1024' },
      }),
    ]);
    const choiceResult = await createProvider(choices).queryStatus('t', imageTask);
    expect(choiceResult.output).toEqual({
      images: [{ url: 'https://cdn/choice-1.png', size: '1024*1024' }],
    });

    const results = createMockFetch([
      taskStatusResponse({
        output: {
          task_status: 'SUCCEEDED',
          results: [{ url: 'https://cdn/result-1.png' }, { noUrl: true }],
        },
        usage: { size: '1280*720' },
      }),
    ]);
    const resultsOutput = await createProvider(results).queryStatus('t', imageTask);
    expect(resultsOutput.output).toEqual({
      images: [{ url: 'https://cdn/result-1.png', size: '1280*720' }],
    });

    const noUsage = createMockFetch([
      taskStatusResponse({
        output: { task_status: 'SUCCEEDED', results: [{ url: 'https://cdn/no-size.png' }] },
      }),
    ]);
    expect((await createProvider(noUsage).queryStatus('t', imageTask)).output).toEqual({
      images: [{ url: 'https://cdn/no-size.png' }],
    });
  });

  it('marks a video task failed when success has no video URL', async () => {
    const mock = createMockFetch([taskStatusResponse({ output: { task_status: 'SUCCEEDED' } })]);
    const result = await createProvider(mock).queryStatus('t', videoTask);
    expect(result.status).toBe('FAILED');
    expect(result.error).toMatchObject({
      code: ErrorCode.PROVIDER_INVALID_OUTPUT,
      recoverability: 'terminal',
    });
  });

  it('maps FAILED tasks with moderation messages and generic failures', async () => {
    const moderation = createMockFetch([
      taskStatusResponse({
        output: { task_status: 'FAILED', code: 'DataInspectionFailed', message: 'sensitive content detected' },
      }),
    ]);
    expect((await createProvider(moderation).queryStatus('t', videoTask)).error).toMatchObject({
      code: ErrorCode.CONTENT_REJECTED,
      recoverability: 'terminal',
    });

    const generic = createMockFetch([
      taskStatusResponse({ output: { task_status: 'FAILED' } }),
    ]);
    expect((await createProvider(generic).queryStatus('t', videoTask)).error).toMatchObject({
      code: ErrorCode.WANX_ERROR,
      message: 'Wanx task failed',
    });
  });

  it.each([
    ['PENDING', 'PENDING'],
    ['RUNNING', 'RUNNING'],
    ['CANCELED', 'CANCELED'],
    ['cancelled', 'CANCELED'],
    ['QUEUED', 'PENDING'],
    ['completed', 'SUCCEEDED'],
    ['strange', 'RUNNING'],
  ] as const)('maps task_status %s to %s', async (upstream, expected) => {
    const mock = createMockFetch([taskStatusResponse({ output: { task_status: upstream } })]);
    const result = await createProvider(mock).queryStatus('t', imageTask);
    expect(result.status).toBe(expected);
  });

  it('leaves output undefined for an unknown SUCCEEDED shape on non-video tasks', async () => {
    const mock = createMockFetch([taskStatusResponse({ output: { task_status: 'SUCCEEDED' } })]);
    const result = await createProvider(mock).queryStatus('t', imageTask);
    expect(result.status).toBe('SUCCEEDED');
    expect(result.output).toBeUndefined();
  });

  it('throws readable errors for HTML 200, empty body, {} and null', async () => {
    const cases: Array<[string, MockFetchResponse, RegExp]> = [
      ['html', { status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html>gateway</html>' }, /HTML/],
      ['empty', { status: 200, contentType: 'application/json', body: '' }, /empty/],
      ['braces', { status: 200, contentType: 'application/json', body: '{}' }, /missing output\.task_status/],
      ['null', { status: 200, contentType: 'application/json', body: 'null' }, /JSON null/],
    ];
    for (const [label, response, pattern] of cases) {
      const mock = createMockFetch([response]);
      const error = await createProvider(mock)
        .queryStatus(`task_${label}`, imageTask)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LlmUpstreamResponseError);
      const readable = error as LlmUpstreamResponseError;
      expect(readable.name).toBe('LlmUpstreamResponseError');
      expect(readable.message).toContain('wanx');
      expect(readable.message).toMatch(/HTTP 200/);
      expect(readable.message).toContain('content-type=');
      expect(readable.message).toContain('first 80 bytes=');
      expect(readable.message).toMatch(pattern);
      expect(readable.code).toBe(ErrorCode.UPSTREAM_RESPONSE_INVALID);
    }
  });

  it('returns RUNNING for a valid response without killing the poll loop', async () => {
    const mock = createMockFetch([
      taskStatusResponse({ request_id: 'req-1', output: { task_id: 'task-ok', task_status: 'RUNNING' } }),
    ]);
    expect((await createProvider(mock).queryStatus('task-ok')).status).toBe('RUNNING');
  });
});

describe('WanxProvider: synchronous images and editing', () => {
  it('generates images synchronously with z-image-turbo and reads choices content', async () => {
    const mock = createMockFetch([
      {
        body: {
          request_id: 'r1',
          output: {
            choices: [
              { message: { role: 'assistant', content: [{ image: 'https://cdn/sync-1.png' }, { image: 'https://cdn/sync-2.png' }] } },
            ],
          },
          usage: { image_count: 2, size: '1024*1024' },
        },
      },
    ]);
    const result = await createProvider(mock).process(
      {
        id: 'img-sync',
        type: ProviderTaskType.IMAGE_GENERATION,
        model: 'z-image-turbo',
        input: { prompt: 'A red teapot', negativePrompt: 'blurry', aspectRatio: '1:1', n: 2 },
      },
      { providerModel: 'z-image-turbo' },
    );
    expect(result.output?.images).toEqual([
      { url: 'https://cdn/sync-1.png', size: '1024*1024' },
      { url: 'https://cdn/sync-2.png', size: '1024*1024' },
    ]);
    expect(mock.calls[0]?.url).toBe(
      'https://wanx.example/services/aigc/multimodal-generation/generation',
    );
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({
      model: 'z-image-turbo',
      input: { messages: [{ role: 'user', content: [{ text: 'A red teapot' }] }] },
      parameters: { n: 2, negative_prompt: 'blurry', aspect_ratio: '1:1', prompt_extend: true, watermark: false },
    });
  });

  it('reports a readable error when synchronous image parsing finds no images', async () => {
    const mock = createMockFetch([{ body: { output: { choices: [] }, usage: {} } }]);
    const result = await createProvider(mock).process(imageTask, { providerModel: 'qwen-image-plus' });
    expect(result.error).toMatchObject({ code: ErrorCode.UPSTREAM_RESPONSE_INVALID });
    expect(result.error?.message).toContain('qwen');
  });

  it('edits images with qwen-image including mask and reference images', async () => {
    const mock = createMockFetch([
      { body: { output: { choices: [{ message: { content: [{ image: 'https://cdn/edited.png' }] } }] }, usage: { size: '1024*1024' } } },
    ]);
    const result = await createProvider(mock).process(
      {
        id: 'img-edit',
        type: ProviderTaskType.IMAGE_TO_IMAGE,
        model: 'qwen-image-edit',
        input: {
          prompt: 'Make it blue',
          imageUrl: 'https://cdn/source.png',
          imageUrls: ['https://cdn/ref-2.png'],
          size: '1024x1024',
          providerOptions: { wanx: { maskImageUrl: 'https://cdn/mask.png' } },
        },
      },
      { providerModel: 'qwen-image-edit' },
    );
    expect(result.output?.images?.[0]?.url).toBe('https://cdn/edited.png');
    const body = JSON.parse(String(mock.calls[0]?.body)) as {
      input: { messages: Array<{ content: Array<{ image?: string; text?: string }> }> };
    };
    expect(body.input.messages[0]?.content).toEqual([
      { image: 'https://cdn/source.png' },
      { image: 'https://cdn/ref-2.png' },
      { image: 'https://cdn/mask.png' },
      { text: 'Make it blue' },
    ]);
  });

  it('supports qwen outpainting and validates its inputs and empty output', async () => {
    const mock = createMockFetch([
      { body: { output: { choices: [{ message: { content: [{ image: 'https://cdn/outpaint.png' }] } }] }, usage: { size: '1024*1024' } } },
      { body: { output: { choices: [{ message: { content: [] } }] } } },
    ]);
    const provider = createProvider(mock);
    const result = await provider.process(
      {
        id: 'img-outpaint',
        type: ProviderTaskType.IMAGE_TO_IMAGE,
        model: 'qwen-image-edit',
        input: {
          prompt: 'Wider scene',
          imageUrl: 'https://cdn/source.png',
          providerOptions: {
            wanx: { expandDirection: ['left', 'top'], expandRatio: 2, canvasSize: '1024x1024' },
          },
        },
      },
      { providerModel: 'qwen-image-edit' },
    );
    expect(result.output?.images?.[0]?.url).toBe('https://cdn/outpaint.png');
    const body = JSON.parse(String(mock.calls[0]?.body)) as {
      input: { messages: Array<{ content: Array<{ image?: string; text?: string }> }> };
      parameters: Record<string, unknown>;
    };
    expect(body.parameters.size).toBe('1024*1024');
    expect(body.input.messages[0]?.content[0]).toEqual({ image: 'https://cdn/source.png' });
    expect(body.input.messages[0]?.content[1]?.text).toContain('left, top');
    expect(body.input.messages[0]?.content[1]?.text).toContain('Wider scene');

    const empty = await provider.process(
      {
        id: 'img-outpaint-empty',
        type: ProviderTaskType.IMAGE_TO_IMAGE,
        model: 'qwen-image-edit',
        input: {
          imageUrl: 'https://cdn/source.png',
          providerOptions: { wanx: { expandDirection: ['right'] } },
        },
      },
      { providerModel: 'qwen-image-edit' },
    );
    expect(empty.error?.code).toBe(ErrorCode.UPSTREAM_RESPONSE_INVALID);

    const missingImage = await provider.process(
      {
        id: 'img-outpaint-missing',
        type: ProviderTaskType.IMAGE_TO_IMAGE,
        model: 'qwen-image-edit',
        input: { providerOptions: { wanx: { expandDirection: ['left'] } } },
      },
      { providerModel: 'qwen-image-edit' },
    );
    expect(missingImage.error).toMatchObject({ code: ErrorCode.INVALID_INPUT, recoverability: 'terminal' });

    const genericEmpty = await createProvider(
      createMockFetch([{ body: { output: { choices: [{ message: { content: [] } }] } } }]),
    ).process(
      {
        id: 'img-edit-empty',
        type: ProviderTaskType.IMAGE_TO_IMAGE,
        model: 'qwen-image-edit',
        input: { prompt: 'x', imageUrl: 'https://cdn/source.png' },
      },
      { providerModel: 'qwen-image-edit' },
    );
    expect(genericEmpty.error?.code).toBe(ErrorCode.UPSTREAM_RESPONSE_INVALID);
  });

  it('rejects image-to-image for non-Qwen models', async () => {
    const result = await createProvider(createMockFetch([{ body: {} }]), {
      retry: { maxRetries: 0 },
    }).process(
      {
        id: 'img-i2i',
        type: ProviderTaskType.IMAGE_TO_IMAGE,
        model: 'wan2.6-t2i',
        input: { prompt: 'x', imageUrl: 'https://cdn/source.png' },
      },
      { providerModel: 'wan2.6-t2i' },
    );
    expect(result.error).toMatchObject({ code: ErrorCode.INVALID_INPUT, recoverability: 'terminal' });
  });
});

describe('WanxProvider: async task submission', () => {
  it('submits async image tasks, mapping kling size and resolution', async () => {
    const mock = createMockFetch([
      { body: { output: { task_id: 'img-async-1', task_status: 'PENDING' } } },
      { body: { output: { task_id: 'img-async-2', task_status: 'PENDING' } } },
      { body: { output: { task_id: 'img-async-3', task_status: 'PENDING' } } },
    ]);
    const provider = createProvider(mock);
    const first = await provider.process(
      {
        id: 'async-1',
        type: ProviderTaskType.IMAGE_GENERATION,
        model: 'wan2.6-t2i',
        input: { prompt: 'cat', size: '1280*720', resolution: '720p', n: 1 },
      },
      { providerModel: 'wan2.6-t2i' },
    );
    expect(first.providerTaskId).toBe('img-async-1');
    expect(mock.calls[0]?.url).toBe('https://wanx.example/services/aigc/image-generation/generation');
    expect(mock.calls[0]?.headers['x-dashscope-async']).toBe('enable');

    await provider.process(
      {
        id: 'async-2',
        type: ProviderTaskType.IMAGE_GENERATION,
        model: 'kling/image',
        input: { prompt: 'cat', size: '1280*720' },
      },
      { providerModel: 'kling/image' },
    );
    expect(JSON.parse(String(mock.calls[1]?.body))).toMatchObject({
      parameters: { aspect_ratio: '16:9', resolution: '1k' },
    });
    expect(JSON.parse(String(mock.calls[1]?.body)).parameters).not.toHaveProperty('size');

    await provider.process(
      {
        id: 'async-3',
        type: ProviderTaskType.IMAGE_GENERATION,
        model: 'kling/image',
        input: { prompt: 'cat', aspectRatio: '9:16', resolution: '2k' },
      },
      { providerModel: 'kling/image' },
    );
    expect(JSON.parse(String(mock.calls[2]?.body))).toMatchObject({
      parameters: { aspect_ratio: '9:16', resolution: '2k' },
    });
  });

  it('returns readable errors for process HTML 200 and {}', async () => {
    const html = createProvider(
      createMockFetch([{ status: 200, contentType: 'text/html', body: '<html>oops</html>' }]),
      { retry: { maxRetries: 0 } },
    );
    const htmlResult = await html.process(imageTask);
    expect(htmlResult.error).toMatchObject({
      code: ErrorCode.UPSTREAM_RESPONSE_INVALID,
      message: expect.stringContaining('HTTP 200'),
    });

    const braces = createProvider(createMockFetch([{ body: {} }]), { retry: { maxRetries: 0 } });
    const bracesResult = await braces.process(imageTask);
    expect(bracesResult).not.toHaveProperty('providerTaskId');
    expect(bracesResult.error?.message).toContain('wanx');
    expect(bracesResult.error?.message).toContain('HTTP 200');
  });

  it('maps DashScope 200 error bodies to typed errors', async () => {
    const mock = createMockFetch([
      { body: { code: 'DataInspectionFailed', message: 'sensitive input detected' } },
    ]);
    const result = await createProvider(mock).process(imageTask);
    expect(result.error).toMatchObject({
      code: ErrorCode.CONTENT_REJECTED,
      recoverability: 'terminal',
    });
  });

  it('routes text-to-video through video-synthesis for wan2.7 models', async () => {
    const mock = createMockFetch([
      { body: { output: { task_id: 'v1' } } },
      { body: { output: { task_id: 'v2' } } },
    ]);
    const provider = createProvider(mock);
    const first = await provider.process(
      {
        id: 't2v-1',
        type: ProviderTaskType.VIDEO_GENERATION,
        model: 'wan2.7',
        input: { prompt: 'Use @图片1 as the hero', duration: 6, aspectRatio: '9:16', size: '1280*720' },
      },
      { providerModel: 'wan2.7-t2v' },
    );
    expect(first.providerTaskId).toBe('v1');
    expect(mock.calls[0]?.url).toBe(
      'https://wanx.example/services/aigc/video-generation/video-synthesis',
    );
    const firstBody = JSON.parse(String(mock.calls[0]?.body)) as Record<string, unknown>;
    expect(firstBody).toMatchObject({
      model: 'wan2.7-t2v',
      input: { prompt: 'Use @图片1 as the hero', negative_prompt: '' },
      parameters: { resolution: '720P', ratio: '9:16', duration: 6, prompt_extend: true, watermark: false },
    });

    await provider.process(
      {
        id: 't2v-2',
        type: ProviderTaskType.VIDEO_GENERATION,
        model: 'wan2.7',
        input: {
          prompt: 'Use @图片1 as the hero',
          providerOptions: { wanx: { promptRefStyle: 'image' } },
        },
      },
      { providerModel: 'wan2.7-t2v' },
    );
    expect(JSON.parse(String(mock.calls[1]?.body))).toMatchObject({
      input: { prompt: 'Use 图1 as the hero' },
      parameters: { ratio: '16:9', resolution: '720P', duration: 5 },
    });
  });

  it('routes legacy text-to-video models to the generation endpoint', async () => {
    const mock = createMockFetch([{ body: { output: { task_id: 'legacy-1' } } }]);
    const result = await createProvider(mock).process(
      {
        id: 't2v-legacy',
        type: ProviderTaskType.VIDEO_GENERATION,
        model: 'wan2.6-t2v',
        input: { prompt: 'Ocean waves', size: '1080*1920', negativePrompt: 'blurry' },
      },
      { providerModel: 'wan2.6-t2v' },
    );
    expect(result.providerTaskId).toBe('legacy-1');
    expect(mock.calls[0]?.url).toBe(
      'https://wanx.example/services/aigc/video-generation/generation',
    );
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({
      input: { prompt: 'Ocean waves', negative_prompt: 'blurry' },
      parameters: { aspect_ratio: '9:16', duration: 5, prompt_extend: true },
    });
  });

  it('supports image-to-video with first/last frames and driving audio', async () => {
    const mock = createMockFetch([{ body: { output: { task_id: 'i2v-1' } } }]);
    const result = await createProvider(mock).process(
      {
        id: 'i2v-1',
        type: ProviderTaskType.IMAGE_TO_VIDEO,
        model: 'wan2.7',
        input: {
          prompt: 'Blink and smile',
          imageUrl: 'https://cdn/first.png',
          lastFrameUrl: 'https://cdn/last.png',
          audioUrl: 'https://cdn/audio.mp3',
          negativePrompt: 'jitter',
          size: '1920*1080',
          resolution: '1080p',
        },
      },
      { providerModel: 'wan2.7-i2v' },
    );
    expect(result.providerTaskId).toBe('i2v-1');
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({
      model: 'wan2.7-i2v',
      input: {
        prompt: 'Blink and smile',
        negative_prompt: 'jitter',
        media: [
          { type: 'first_frame', url: 'https://cdn/first.png' },
          { type: 'last_frame', url: 'https://cdn/last.png' },
          { type: 'driving_audio', url: 'https://cdn/audio.mp3' },
        ],
      },
      parameters: { resolution: '1080P', prompt_extend: true, duration: 5 },
    });
  });

  it('requires an input image for image-to-video unless a reference model is used', async () => {
    const result = await createProvider(createMockFetch([{ body: {} }])).process(
      {
        id: 'i2v-missing',
        type: ProviderTaskType.IMAGE_TO_VIDEO,
        model: 'wan2.7',
        input: { prompt: 'x' },
      },
      { providerModel: 'wan2.7-i2v' },
    );
    expect(result.error).toMatchObject({ code: ErrorCode.INVALID_INPUT, recoverability: 'terminal' });
  });

  it('builds wan2.7 reference-to-video media with voice and enforces the 5-asset cap', async () => {
    const mock = createMockFetch([
      { body: { output: { task_id: 'r2v-1' } } },
      { body: { output: { task_id: 'r2v-2' } } },
    ]);
    const provider = createProvider(mock);
    const result = await provider.process(
      {
        id: 'r2v',
        type: ProviderTaskType.IMAGE_TO_VIDEO,
        model: 'wan2.7',
        input: {
          prompt: 'Keep character consistent',
          imageUrl: 'https://cdn/main.png',
          imageUrls: ['https://cdn/a.png', 'https://cdn/b.png'],
          videoUrl: 'https://cdn/ref.mp4',
          audioUrl: 'https://cdn/voice.mp3',
        },
      },
      { providerModel: 'wan2.7-r2v' },
    );
    expect(result.providerTaskId).toBe('r2v-1');
    const body = JSON.parse(String(mock.calls[0]?.body)) as { input: { media: Array<Record<string, string>> } };
    expect(body.input.media).toEqual([
      { type: 'first_frame', url: 'https://cdn/main.png' },
      { type: 'reference_image', url: 'https://cdn/a.png', reference_voice: 'https://cdn/voice.mp3' },
      { type: 'reference_image', url: 'https://cdn/b.png', reference_voice: 'https://cdn/voice.mp3' },
      { type: 'reference_video', url: 'https://cdn/ref.mp4', reference_voice: 'https://cdn/voice.mp3' },
    ]);
    expect(JSON.parse(String(mock.calls[0]?.body)).parameters).not.toHaveProperty('ratio');

    const singleImage = await provider.process(
      {
        id: 'r2v-single',
        type: ProviderTaskType.IMAGE_TO_VIDEO,
        model: 'wan2.7',
        input: {
          prompt: 'Single ref',
          imageUrl: 'https://cdn/only.png',
          audioUrl: 'https://cdn/voice.mp3',
          size: '720*1280',
        },
      },
      { providerModel: 'wan2.7-r2v' },
    );
    expect(singleImage.providerTaskId).toBe('r2v-2');
    expect(JSON.parse(String(mock.calls[1]?.body))).toMatchObject({
      input: {
        media: [{ type: 'reference_image', url: 'https://cdn/only.png', reference_voice: 'https://cdn/voice.mp3' }],
      },
      parameters: { resolution: '720P' },
    });
    expect(JSON.parse(String(mock.calls[1]?.body)).parameters).not.toHaveProperty('ratio');

    const tooMany = await provider.process(
      {
        id: 'r2v-many',
        type: ProviderTaskType.IMAGE_TO_VIDEO,
        model: 'wan2.7',
        input: { prompt: 'x', imageUrls: ['1', '2', '3', '4', '5', '6'], videoUrl: 'https://cdn/v.mp4' },
      },
      { providerModel: 'wan2.7-r2v' },
    );
    expect(tooMany.error?.code).toBe(ErrorCode.INVALID_INPUT);

    const none = await provider.process(
      {
        id: 'r2v-none',
        type: ProviderTaskType.IMAGE_TO_VIDEO,
        model: 'wan2.7',
        input: { prompt: 'x' },
      },
      { providerModel: 'wan2.7-r2v' },
    );
    expect(none.error?.code).toBe(ErrorCode.INVALID_INPUT);
  });

  it('validates HappyHorse reference-to-video inputs', async () => {
    const mock = createMockFetch([{ body: { output: { task_id: 'hh-1' } } }]);
    const provider = createProvider(mock);
    const ok = await provider.process(
      {
        id: 'hh-ok',
        type: ProviderTaskType.IMAGE_TO_VIDEO,
        model: 'happyhorse-1.0',
        input: { prompt: 'x', imageUrl: 'https://cdn/a.png', imageUrls: ['https://cdn/b.png'] },
      },
      { providerModel: 'happyhorse-1.0-r2v' },
    );
    expect(ok.providerTaskId).toBe('hh-1');
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({
      input: {
        media: [
          { type: 'reference_image', url: 'https://cdn/a.png' },
          { type: 'reference_image', url: 'https://cdn/b.png' },
        ],
      },
    });

    for (const input of [
      { prompt: 'x', imageUrl: 'https://cdn/a.png', videoUrl: 'https://cdn/v.mp4' },
      { prompt: 'x', imageUrl: 'https://cdn/a.png', audioUrl: 'https://cdn/a.mp3' },
      { prompt: 'x' },
      { prompt: 'x', imageUrls: ['1', '2', '3', '4', '5', '6'] },
    ]) {
      const result = await provider.process(
        { id: 'hh-bad', type: ProviderTaskType.IMAGE_TO_VIDEO, model: 'happyhorse-1.0', input },
        { providerModel: 'happyhorse-1.0-r2v' },
      );
      expect(result.error).toMatchObject({ code: ErrorCode.INVALID_INPUT, recoverability: 'terminal' });
    }
  });

  it('submits wan2.7 and HappyHorse video edits with their reference limits', async () => {
    const mock = createMockFetch([
      { body: { output: { task_id: 'edit-1' } } },
      { body: { output: { task_id: 'edit-2' } } },
    ]);
    const provider = createProvider(mock);
    const wanEdit = await provider.process(
      {
        id: 'edit-wan',
        type: ProviderTaskType.VIDEO_TO_VIDEO,
        model: 'wan2.7',
        input: {
          prompt: 'Make it claymation',
          sourceVideoUrl: 'https://cdn/source.mp4',
          imageUrls: ['https://cdn/ref.png'],
        },
      },
      { providerModel: 'wan2.7-videoedit' },
    );
    expect(wanEdit.providerTaskId).toBe('edit-1');
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({
      input: {
        media: [
          { type: 'video', url: 'https://cdn/source.mp4' },
          { type: 'reference_image', url: 'https://cdn/ref.png' },
        ],
      },
      parameters: { resolution: '720P', prompt_extend: true, watermark: false },
    });

    const hhEdit = await provider.process(
      {
        id: 'edit-hh',
        type: ProviderTaskType.VIDEO_TO_VIDEO,
        model: 'happyhorse-1.0',
        input: { prompt: 'Replace outfit', sourceVideoUrl: 'https://cdn/source.mp4' },
      },
      { providerModel: 'happyhorse-1.0-video-edit' },
    );
    expect(hhEdit.providerTaskId).toBe('edit-2');
    expect(JSON.parse(String(mock.calls[1]?.body))).toMatchObject({
      parameters: { resolution: '720P', watermark: false },
    });
    expect(JSON.parse(String(mock.calls[1]?.body)).parameters).not.toHaveProperty('prompt_extend');

    const badModel = await provider.process(
      {
        id: 'edit-bad-model',
        type: ProviderTaskType.VIDEO_TO_VIDEO,
        model: 'wan2.6-t2v',
        input: { prompt: 'x', sourceVideoUrl: 'https://cdn/source.mp4' },
      },
      { providerModel: 'wan2.6-t2v' },
    );
    expect(badModel.error?.code).toBe(ErrorCode.INVALID_INPUT);

    const missingSource = await provider.process(
      {
        id: 'edit-no-source',
        type: ProviderTaskType.VIDEO_TO_VIDEO,
        model: 'wan2.7',
        input: { prompt: 'x' },
      },
      { providerModel: 'wan2.7-videoedit' },
    );
    expect(missingSource.error?.code).toBe(ErrorCode.INVALID_INPUT);

    for (const [model, count] of [
      ['wan2.7-videoedit', 5],
      ['happyhorse-1.0-video-edit', 6],
    ] as const) {
      const tooMany = await provider.process(
        {
          id: 'edit-many',
          type: ProviderTaskType.VIDEO_TO_VIDEO,
          model,
          input: {
            prompt: 'x',
            sourceVideoUrl: 'https://cdn/source.mp4',
            imageUrls: Array.from({ length: count }, (_, index) => `https://cdn/${index}.png`),
          },
        },
        { providerModel: model },
      );
      expect(tooMany.error?.code).toBe(ErrorCode.INVALID_INPUT);
    }
  });

  it('honours constructor defaults and env overrides for default models', async () => {
    const mock = createMockFetch([
      { body: { output: { task_id: 'env-1' } } },
      { body: { output: { task_id: 'opt-1' } } },
      { body: { output: { task_id: 'opt-2' } } },
      { body: { output: { task_id: 'edit-default' } } },
    ]);
    const fromEnv = createProvider(mock, { env: { WANX_IMAGE_MODEL: 'env-image-model' } });
    await fromEnv.process({ ...imageTask, model: '' });
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({ model: 'env-image-model' });

    const fromOptions = createProvider(mock, {
      defaultImageModel: 'opt-image',
      defaultVideoModel: 'opt-video',
      defaultImageToVideoModel: 'opt-i2v',
    });
    await fromOptions.process({ ...imageTask, model: '' });
    await fromOptions.process({ ...videoTask, model: '' });
    expect(JSON.parse(String(mock.calls[2]?.body))).toMatchObject({ model: 'opt-video' });
    await fromOptions.process({
      id: 'edit-default',
      type: ProviderTaskType.VIDEO_TO_VIDEO,
      model: '',
      input: { prompt: 'x', sourceVideoUrl: 'https://cdn/source.mp4' },
    });
    expect(JSON.parse(String(mock.calls[3]?.body))).toMatchObject({ model: 'wan2.7-videoedit' });
  });

  it('returns typed errors for unsupported tasks and missing credentials', async () => {
    const unsupported = await createProvider(createMockFetch([{ body: {} }])).process({
      id: 'tts',
      type: ProviderTaskType.TEXT_TO_SPEECH,
      model: 'wan2.6-t2i',
      input: { prompt: 'hello' },
    });
    expect(unsupported.error).toMatchObject({ code: ErrorCode.UNSUPPORTED_TASK, recoverability: 'terminal' });

    const noKey = new WanxProvider(
      providerOptions({ credentials: (await import('../helpers')).createCredentials({ wanx: { apiKey: '' } }) }),
    );
    const missing = await noKey.process(imageTask);
    expect(missing.error).toMatchObject({
      code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
      recoverability: 'terminal',
    });
  });

  it('passes AbortSignal to submit requests', async () => {
    const mock = createMockFetch([{ body: { output: { task_id: 'signal-1' } } }]);
    const controller = new AbortController();
    const result = await createProvider(mock).process(imageTask, { signal: controller.signal });
    expect(result.providerTaskId).toBe('signal-1');
    expect(mock.calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('WanxProvider: cancel', () => {
  it('returns true when DashScope accepts the cancel', async () => {
    const mock = createMockFetch([{ body: { request_id: 'req-cancel' } }]);
    expect(await createProvider(mock).cancel('task-123')).toBe(true);
    expect(mock.calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://wanx.example/tasks/task-123/cancel',
      headers: { authorization: 'Bearer wanx-key' },
    });
  });

  it('returns false on an upstream error code or thrown request', async () => {
    const coded = createMockFetch([{ body: { code: 'TaskNotFound', message: 'missing' } }]);
    expect(await createProvider(coded).cancel('task-404')).toBe(false);
    const failing = createMockFetch([{ status: 500, body: { message: 'down' } }]);
    expect(
      await createProvider(failing, { retry: { maxRetries: 0 } }).cancel('task-500'),
    ).toBe(false);
  });
});

describe('WanxProvider: error contract (10 classes)', () => {
  it.each(ERROR_CONTRACT_CASES)('$label -> $expectedCode ($expectedRecoverability)', async (testCase) => {
    const fetchImpl = testCase.timeout
      ? hangingFetch
      : createMockFetch([testCase.response ?? { body: {} }]);
    const provider = createProvider(fetchImpl, {
      retry: { maxRetries: testCase.timeout ? 0 : 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
    });
    const result = await provider.process(imageTask, { providerModel: 'wan2.6-t2i' });
    expect(result.error).toMatchObject({
      code: testCase.expectedCode,
      recoverability: testCase.expectedRecoverability,
      providerName: 'wanx',
    });
    expect(result.output).toBeUndefined();
    expect(result.providerTaskId).toBeUndefined();
  });

  it.each(ERROR_CONTRACT_CASES)(
    'queryStatus: $label -> $expectedCode ($expectedRecoverability)',
    async (testCase) => {
      const fetchImpl = testCase.timeout
        ? hangingFetch
        : createMockFetch([testCase.response ?? { body: {} }]);
      const provider = createProvider(fetchImpl, {
        retry: { maxRetries: testCase.timeout ? 0 : 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
      });
      await expect(provider.queryStatus('task-contract', videoTask)).rejects.toMatchObject({
        code: testCase.expectedCode,
        recoverability: testCase.expectedRecoverability,
        providerName: 'wanx',
      });
    },
  );
});
