import type { ProviderRuntimeOptions } from '../core/contracts';
import { ErrorCode, ProviderError, upstreamFailure } from '../core/errors';
import { asArray, asRecord, readNumber, readString } from '../core/json';
import { upstreamShapeError } from '../core/upstream-response';
import {
  ProviderTaskType,
  type AIProvider,
  type ImageOutput,
  type ProviderProcessOptions,
  type ProviderTask,
  type ProviderTaskQueryResult,
  type ProviderTaskStatus,
  type TaskProcessResult,
} from '../core/types';
import { BaseProvider, joinUrl } from './base';

type JsonRecord = Record<string, unknown>;

export interface WanxProviderOptions extends ProviderRuntimeOptions {
  defaultImageModel?: string;
  defaultVideoModel?: string;
  defaultImageToVideoModel?: string;
  /** Timeout for image generation/editing requests (default 120 seconds). */
  requestTimeoutMs?: number;
}

const SIZE_TO_RATIO: Readonly<Record<string, string>> = {
  '1920*1080': '16:9',
  '1280*720': '16:9',
  '832*480': '16:9',
  '1080*1920': '9:16',
  '720*1280': '9:16',
  '1024*1024': '1:1',
  '960*960': '1:1',
  '1024*768': '4:3',
  '768*1024': '3:4',
};

const SIZE_TO_RESOLUTION: Readonly<Record<string, string>> = {
  '1920*1080': '1080P',
  '1080*1920': '1080P',
  '1280*720': '720P',
  '720*1280': '720P',
  '832*480': '480P',
  '1024*1024': '720P',
  '960*960': '720P',
  '1024*768': '720P',
  '768*1024': '720P',
};

const KLING_SIZE_TO_RATIO: Readonly<Record<string, string>> = {
  '1024*1024': '1:1',
  '1280*720': '16:9',
  '720*1280': '9:16',
  '1280*1024': '5:4',
  '1024*1280': '4:5',
};

const LEGACY_SIZE_TO_RATIO: Readonly<Record<string, string>> = {
  '1920*1080': '16:9',
  '1280*720': '16:9',
  '832*480': '16:9',
  '1080*1920': '9:16',
  '720*1280': '9:16',
  '960*960': '1:1',
};

const ALLOWED_VIDEO_RATIOS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4']);

const DIRECTION_LABELS: Readonly<Record<string, string>> = {
  top: 'top',
  bottom: 'bottom',
  left: 'left',
  right: 'right',
};

/**
 * Alibaba Cloud DashScope (Wanx / Qwen-Image / Kling / HappyHorse) adapter.
 *
 * Supports synchronous and asynchronous image generation, Qwen image editing and
 * outpainting, text-to-video, image-to-video, reference-to-video and video editing.
 */
export class WanxProvider extends BaseProvider implements AIProvider {
  private readonly defaultImageModel: string;
  private readonly defaultVideoModel: string;
  private readonly defaultI2vModel: string;
  private readonly requestTimeoutMs: number;

  constructor(options: WanxProviderOptions) {
    super(options);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    const env = options.env ?? process.env;
    this.defaultImageModel =
      options.defaultImageModel?.trim() || env.WANX_IMAGE_MODEL?.trim() || 'wan2.6-t2i';
    this.defaultVideoModel =
      options.defaultVideoModel?.trim() || env.WANX_VIDEO_MODEL?.trim() || 'wan2.6-t2v';
    this.defaultI2vModel =
      options.defaultImageToVideoModel?.trim() || env.WANX_I2V_MODEL?.trim() || 'wan2.6-i2v';
  }

  async process(
    task: ProviderTask,
    options?: ProviderProcessOptions,
  ): Promise<TaskProcessResult> {
    const providerName = options?.providerName ?? 'wanx';
    const providerModel =
      options?.providerModel?.trim() ||
      task.model?.trim() ||
      this.resolveDefaultProviderModel(task.type);
    try {
      const credential = this.requireApiKey('wanx');
      this.logInfo(`Wanx processing task ${task.id}: type=${task.type}, model=${providerModel}`);

      switch (task.type) {
        case ProviderTaskType.IMAGE_GENERATION: {
          if (providerModel === 'z-image-turbo' || this.isQwenImageModel(providerModel)) {
            const images = await this.textToImageSync(task, providerModel, credential, options);
            return { output: { images } };
          }
          const providerTaskId = await this.textToImageAsync(task, providerModel, credential, options);
          return { providerTaskId };
        }
        case ProviderTaskType.IMAGE_TO_IMAGE: {
          if (this.isQwenImageModel(providerModel)) {
            const images = await this.qwenImageEdit(task, providerModel, credential, options);
            return { output: { images } };
          }
          throw new ProviderError(
            ErrorCode.INVALID_INPUT,
            `Image-to-image is not supported for model "${providerModel}"`,
            { recoverability: 'terminal', providerName, providerModel },
          );
        }
        case ProviderTaskType.VIDEO_GENERATION: {
          const providerTaskId = await this.textToVideo(task, providerModel, credential, options);
          return { providerTaskId };
        }
        case ProviderTaskType.IMAGE_TO_VIDEO: {
          const providerTaskId = await this.imageToVideo(task, providerModel, credential, options);
          return { providerTaskId };
        }
        case ProviderTaskType.VIDEO_TO_VIDEO: {
          const providerTaskId = await this.videoEdit(task, providerModel, credential, options);
          return { providerTaskId };
        }
        default:
          throw this.unsupportedTask('wanx', task);
      }
    } catch (error) {
      this.logError(`Wanx task ${task.id} failed`);
      return this.toErrorResult(error, {
        providerName,
        providerModel,
        fallbackCode: ErrorCode.WANX_ERROR,
      });
    }
  }

  async queryStatus(
    providerTaskId: string,
    task?: ProviderTask,
  ): Promise<ProviderTaskQueryResult> {
    try {
      this.requireApiKey('wanx');
      return await this.queryTask(providerTaskId, task);
    } catch (error) {
      throw this.normalizeError(error, {
        providerName: 'wanx',
        providerModel: task?.model,
        fallbackCode: ErrorCode.WANX_ERROR,
      });
    }
  }

  async cancel(providerTaskId: string, task?: ProviderTask): Promise<boolean> {
    try {
      const credential = this.requireApiKey('wanx');
      const data = await this.requestJson<JsonRecord>(
        'wanx',
        task?.model,
        joinUrl(credential.baseUrl, `/tasks/${encodeURIComponent(providerTaskId)}/cancel`),
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${credential.apiKey}` },
          expectation: 'DashScope cancel response',
          structureHint: 'not a DashScope cancel response',
        },
      );
      const code = readString(data, 'code');
      if (code) {
        this.logWarn(
          `Wanx cancel failed for ${providerTaskId}: ${code} - ${readString(data, 'message') ?? ''}`,
        );
        return false;
      }
      return true;
    } catch (error) {
      this.logError(
        `Wanx cancel failed for ${providerTaskId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private async textToImageSync(
    task: ProviderTask,
    model: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<ImageOutput[]> {
    const parameters: Record<string, unknown> = {
      n: task.input.n || 1,
      negative_prompt: task.input.negativePrompt || '',
      prompt_extend: true,
      watermark: false,
    };
    if (task.input.aspectRatio) {
      parameters.aspect_ratio = task.input.aspectRatio;
    } else {
      parameters.size = task.input.size || '1024*1024';
    }

    const data = await this.syncImageRequest(
      model,
      {
        model,
        input: { messages: [{ role: 'user', content: [{ text: task.input.prompt || '' }] }] },
        parameters,
      },
      credential,
      options,
    );
    const content = this.readChoiceContent(data);
    const images = this.extractImagesFromContent(content, readString(asRecord(data.usage), 'size'));
    if (images.length === 0) {
      throw upstreamShapeError(
        data,
        'synchronous image response {"output":{"choices":[{"message":{"content":[{"image":"..."}]}}]}}',
        { providerName: 'wanx', providerModel: model },
        'no image URLs found in the synchronous image response',
      );
    }
    return images;
  }

  private async qwenImageEdit(
    task: ProviderTask,
    model: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<ImageOutput[]> {
    const wanxOptions = task.input.providerOptions?.wanx;
    if (wanxOptions?.expandDirection && wanxOptions.expandDirection.length > 0) {
      return this.qwenImageOutpaint(task, model, credential, options);
    }

    const content: Array<{ image?: string; text?: string }> = [];
    if (task.input.imageUrl) content.push({ image: task.input.imageUrl });
    for (const url of task.input.imageUrls ?? []) {
      content.push({ image: url });
    }
    if (wanxOptions?.maskImageUrl) content.push({ image: wanxOptions.maskImageUrl });
    content.push({ text: task.input.prompt || '' });

    const parameters: Record<string, unknown> = {
      n: task.input.n || 1,
      negative_prompt: task.input.negativePrompt || ' ',
      prompt_extend: true,
      watermark: false,
    };
    if (task.input.aspectRatio) {
      parameters.aspect_ratio = task.input.aspectRatio;
    } else {
      parameters.size = task.input.size || '1024*1024';
    }

    const data = await this.syncImageRequest(
      model,
      {
        model,
        input: { messages: [{ role: 'user', content }] },
        parameters,
      },
      credential,
      options,
    );
    const images = this.extractImagesFromContent(
      this.readChoiceContent(data),
      readString(asRecord(data.usage), 'size'),
    );
    if (images.length === 0) {
      throw upstreamShapeError(
        data,
        'synchronous image edit response {"output":{"choices":[{"message":{"content":[{"image":"..."}]}}]}}',
        { providerName: 'wanx', providerModel: model },
        'no image URLs found in the image edit response',
      );
    }
    return images;
  }

  private async qwenImageOutpaint(
    task: ProviderTask,
    model: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<ImageOutput[]> {
    const wanxOptions = task.input.providerOptions?.wanx;
    const directions = wanxOptions?.expandDirection ?? [];
    const ratio = wanxOptions?.expandRatio || 1.5;
    if (!task.input.imageUrl) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'Outpainting requires the source imageUrl',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }
    this.logInfo(
      `Qwen outpaint: model=${model}, directions=${directions.join(',')}, ratio=${ratio}`,
    );

    const directionText = directions.map((direction) => DIRECTION_LABELS[direction] || direction).join(', ');
    const outpaintPrompt = [
      `Keep the subject, composition, lighting, color and style of the original image unchanged; extend only the ${directionText} edge(s) of the frame.`,
      'The extended area must blend naturally with the original edges.',
      'Do not modify, move or remove anything in the original image.',
      task.input.prompt || '',
    ]
      .filter(Boolean)
      .join('\n');

    const parameters: Record<string, unknown> = {
      n: task.input.n || 1,
      negative_prompt: task.input.negativePrompt || 'blurry, distorted, inconsistent content, hard edges',
      prompt_extend: true,
      watermark: false,
      size: (wanxOptions?.canvasSize || '2048*2048').replace(/x/g, '*'),
    };

    const data = await this.syncImageRequest(
      model,
      {
        model,
        input: {
          messages: [
            { role: 'user', content: [{ image: task.input.imageUrl }, { text: outpaintPrompt }] },
          ],
        },
        parameters,
      },
      credential,
      options,
    );
    const images = this.extractImagesFromContent(
      this.readChoiceContent(data),
      readString(asRecord(data.usage), 'size'),
    );
    if (images.length === 0) {
      throw upstreamShapeError(
        data,
        'outpainting response {"output":{"choices":[{"message":{"content":[{"image":"..."}]}}]}}',
        { providerName: 'wanx', providerModel: model },
        'no image URLs found in the outpainting response',
      );
    }
    return images;
  }

  private async syncImageRequest(
    model: string,
    body: Record<string, unknown>,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<JsonRecord> {
    const data = await this.requestJson<JsonRecord>(
      'wanx',
      model,
      joinUrl(credential.baseUrl, '/services/aigc/multimodal-generation/generation'),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${credential.apiKey}`,
        },
        body: JSON.stringify(body),
        timeout: this.requestTimeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        expectation: 'DashScope JSON response',
        structureHint: 'not a DashScope image response',
      },
    );
    this.assertNoUpstreamCode(data, model);
    return data;
  }

  private async textToImageAsync(
    task: ProviderTask,
    model: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<string> {
    const parameters: Record<string, unknown> = {
      n: task.input.n || 1,
      negative_prompt: task.input.negativePrompt || '',
      prompt_extend: true,
      watermark: false,
    };
    const isKling = model.startsWith('kling/');
    if (task.input.aspectRatio) {
      parameters.aspect_ratio = task.input.aspectRatio;
      if (isKling) parameters.resolution = task.input.resolution || '1k';
    } else if (task.input.size) {
      if (isKling) {
        parameters.aspect_ratio = KLING_SIZE_TO_RATIO[task.input.size] || '1:1';
        parameters.resolution = task.input.resolution || '1k';
      } else {
        parameters.size = task.input.size;
      }
    } else if (isKling) {
      parameters.aspect_ratio = '1:1';
      parameters.resolution = '1k';
    }

    const data = await this.submitAsyncTask(
      model,
      '/services/aigc/image-generation/generation',
      {
        model,
        input: { messages: [{ role: 'user', content: [{ text: task.input.prompt || '' }] }] },
        parameters,
      },
      credential,
      options,
    );
    return this.requireCreatedTaskId(data, model);
  }

  private async textToVideo(
    task: ProviderTask,
    model: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<string> {
    if (this.usesVideoSynthesisEndpoint(model)) {
      const data = await this.submitAsyncTask(
        model,
        '/services/aigc/video-generation/video-synthesis',
        {
          model,
          input: {
            prompt: this.translatePromptRefs(task, task.input.prompt || ''),
            negative_prompt: task.input.negativePrompt || '',
          },
          parameters: {
            resolution: this.resolveVideoResolution(task),
            ratio: this.resolveVideoRatio(task),
            duration: task.input.duration || 5,
            prompt_extend: true,
            watermark: false,
          },
        },
        credential,
        options,
      );
      return this.requireCreatedTaskId(data, model);
    }

    const data = await this.submitAsyncTask(
      model,
      '/services/aigc/video-generation/generation',
      {
        model,
        input: {
          prompt: this.translatePromptRefs(task, task.input.prompt || ''),
          negative_prompt: task.input.negativePrompt || '',
        },
        parameters: {
          aspect_ratio: this.resolveLegacyVideoAspectRatio(task),
          duration: task.input.duration || 5,
          prompt_extend: true,
        },
      },
      credential,
      options,
    );
    return this.requireCreatedTaskId(data, model);
  }

  private async imageToVideo(
    task: ProviderTask,
    model: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<string> {
    if (this.isReferenceToVideoModel(model)) {
      return this.referenceToVideo(task, model, credential, options);
    }
    if (!task.input.imageUrl) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'Image-to-video requires at least one input image (imageUrl)',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }

    const media: Array<{ type: string; url: string }> = [
      { type: 'first_frame', url: task.input.imageUrl },
    ];
    if (task.input.lastFrameUrl) {
      media.push({ type: 'last_frame', url: task.input.lastFrameUrl });
    }
    if (task.input.audioUrl) {
      media.push({ type: 'driving_audio', url: task.input.audioUrl });
    }

    const input: Record<string, unknown> = {
      prompt: this.translatePromptRefs(task, task.input.prompt || ''),
      media,
    };
    if (task.input.negativePrompt) input.negative_prompt = task.input.negativePrompt;

    const data = await this.submitAsyncTask(
      model,
      '/services/aigc/video-generation/video-synthesis',
      {
        model,
        input,
        parameters: {
          resolution: this.resolveVideoResolution(task),
          prompt_extend: true,
          duration: task.input.duration || 5,
        },
      },
      credential,
      options,
    );
    return this.requireCreatedTaskId(data, model);
  }

  private async referenceToVideo(
    task: ProviderTask,
    model: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<string> {
    const media = this.buildReferenceMedia(task, model);
    if (media.length === 0) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'Reference-to-video requires at least one reference image or video',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }

    const parameters: Record<string, unknown> = {
      resolution: this.resolveVideoResolution(task),
      duration: task.input.duration || 5,
      prompt_extend: true,
      watermark: false,
    };
    if (!task.input.imageUrl) {
      parameters.ratio = this.resolveVideoRatio(task);
    }
    const input: Record<string, unknown> = {
      prompt: this.translatePromptRefs(task, task.input.prompt || ''),
      media,
    };
    if (task.input.negativePrompt) input.negative_prompt = task.input.negativePrompt;

    const data = await this.submitAsyncTask(
      model,
      '/services/aigc/video-generation/video-synthesis',
      { model, input, parameters },
      credential,
      options,
    );
    return this.requireCreatedTaskId(data, model);
  }

  private async videoEdit(
    task: ProviderTask,
    model: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<string> {
    if (!this.isVideoEditModel(model)) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        `Video editing is not supported for model "${model}"`,
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }
    const sourceVideoUrl = task.input.sourceVideoUrl?.trim();
    if (!sourceVideoUrl) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'Video editing requires sourceVideoUrl',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }

    const referenceImages = (task.input.imageUrls ?? []).filter(
      (url): url is string => typeof url === 'string' && url.trim().length > 0,
    );
    const isHappyHorse = this.isHappyHorseVideoEditModel(model);
    const maxReferenceImages = isHappyHorse ? 5 : 4;
    if (referenceImages.length > maxReferenceImages) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        isHappyHorse
          ? 'HappyHorse video editing supports at most 5 reference images'
          : 'Wan 2.7 video editing supports at most 4 reference images',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }

    const data = await this.submitAsyncTask(
      model,
      '/services/aigc/video-generation/video-synthesis',
      {
        model,
        input: {
          prompt: this.translatePromptRefs(task, task.input.prompt || ''),
          media: [
            { type: 'video', url: sourceVideoUrl },
            ...referenceImages.map((url) => ({ type: 'reference_image', url })),
          ],
        },
        parameters: isHappyHorse
          ? { resolution: this.resolveVideoResolution(task), watermark: false }
          : { resolution: this.resolveVideoResolution(task), prompt_extend: true, watermark: false },
      },
      credential,
      options,
    );
    return this.requireCreatedTaskId(data, model);
  }

  private async submitAsyncTask(
    model: string,
    path: string,
    body: Record<string, unknown>,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<JsonRecord> {
    const data = await this.requestJson<JsonRecord>(
      'wanx',
      model,
      joinUrl(credential.baseUrl, path),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${credential.apiKey}`,
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify(body),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        expectation: 'DashScope JSON response',
        structureHint: 'not a DashScope task response',
      },
    );
    this.assertNoUpstreamCode(data, model);
    return data;
  }

  private buildReferenceMedia(task: ProviderTask, model: string): Array<Record<string, string>> {
    if (this.isHappyHorseReferenceModel(model)) {
      return this.buildHappyHorseReferenceMedia(task, model);
    }

    const media: Array<Record<string, string>> = [];
    if (task.input.imageUrl) {
      if (!task.input.imageUrls?.length && !task.input.videoUrl) {
        media.push(
          this.buildReferenceMediaItem('reference_image', task.input.imageUrl, task.input.audioUrl),
        );
      } else {
        media.push({ type: 'first_frame', url: task.input.imageUrl });
      }
    }
    for (const url of task.input.imageUrls?.slice(0, 5) ?? []) {
      media.push(this.buildReferenceMediaItem('reference_image', url, task.input.audioUrl));
    }
    if (task.input.videoUrl) {
      media.push(
        this.buildReferenceMediaItem('reference_video', task.input.videoUrl, task.input.audioUrl),
      );
    }
    const referenceMediaCount = media.filter(
      (item) => item.type === 'reference_image' || item.type === 'reference_video',
    ).length;
    if (referenceMediaCount > 5) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'Reference images and reference videos may not exceed 5 combined',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }
    return media;
  }

  private buildHappyHorseReferenceMedia(
    task: ProviderTask,
    model: string,
  ): Array<Record<string, string>> {
    if (task.input.videoUrl) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'HappyHorse reference-to-video does not support reference video input',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }
    if (task.input.audioUrl) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'HappyHorse reference-to-video does not support reference audio input',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }
    const referenceImages = [task.input.imageUrl, ...(task.input.imageUrls ?? [])].filter(
      (url): url is string => typeof url === 'string' && url.trim().length > 0,
    );
    if (referenceImages.length === 0) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'HappyHorse reference-to-video requires at least one reference image',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }
    if (referenceImages.length > 5) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'Reference images may not exceed 5 for HappyHorse reference-to-video',
        { recoverability: 'terminal', providerName: 'wanx', providerModel: model },
      );
    }
    return referenceImages.map((url) => ({ type: 'reference_image', url }));
  }

  private buildReferenceMediaItem(
    type: 'reference_image' | 'reference_video',
    url: string,
    audioUrl?: string,
  ): Record<string, string> {
    return { type, url, ...(audioUrl ? { reference_voice: audioUrl } : {}) };
  }

  /** Opt-in prompt token translation: `@图片N` -> `图N` when `promptRefStyle === 'image'`. */
  private translatePromptRefs(task: ProviderTask, prompt: string): string {
    if (task.input.providerOptions?.wanx?.promptRefStyle !== 'image') return prompt;
    return prompt.replace(/@图片(\d+)/g, '图$1');
  }

  private resolveVideoOutputDuration(task: ProviderTask | undefined, upstreamDuration: number): number {
    if (task?.type !== ProviderTaskType.VIDEO_TO_VIDEO) return upstreamDuration;
    const requested = task.input?.duration;
    if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
      return requested;
    }
    return upstreamDuration;
  }

  private async queryTask(taskId: string, task?: ProviderTask): Promise<ProviderTaskQueryResult> {
    const credential = this.requireApiKey('wanx');
    const data = await this.requestJson<JsonRecord>(
      'wanx',
      task?.model,
      joinUrl(credential.baseUrl, `/tasks/${encodeURIComponent(taskId)}`),
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${credential.apiKey}` },
        expectation: 'DashScope task query JSON',
        structureHint: 'not a DashScope task response',
      },
    );
    this.assertNoUpstreamCode(data, task?.model);

    const output = asRecord(data.output);
    const rawStatus = readString(output, 'task_status');
    if (!rawStatus) {
      throw upstreamShapeError(
        data,
        'DashScope task query response {"output":{"task_status":"..."}}',
        { providerName: 'wanx', providerModel: task?.model },
        'missing output.task_status',
      );
    }
    const status = this.normalizeStatus(rawStatus);
    const result: ProviderTaskQueryResult = { status };

    if (status === 'SUCCEEDED') {
      const outputRecord = output ?? {};
      const usage = asRecord(data.usage);
      let videoUrl = readString(outputRecord, 'video_url');
      let duration = 5;
      let size = '1280*720';

      if (videoUrl) {
        duration = readNumber(usage, 'duration') ?? duration;
        size = readString(usage, 'size') ?? size;
      } else {
        const videoResult =
          asRecord(outputRecord.video_result) ??
          asRecord(outputRecord.video) ??
          asRecord(outputRecord.videoUrl);
        const nestedUrl = readString(videoResult, 'video_url', 'url', 'videoUrl');
        if (videoResult && nestedUrl) {
          videoUrl = nestedUrl;
          duration = readNumber(videoResult, 'duration') ?? duration;
          size = readString(videoResult, 'size') ?? size;
        }
      }

      if (videoUrl) {
        result.output = {
          video: { url: videoUrl, duration: this.resolveVideoOutputDuration(task, duration), size },
        };
      } else if (this.requiresVideoOutput(task)) {
        result.status = 'FAILED';
        result.error = {
          code: ErrorCode.PROVIDER_INVALID_OUTPUT,
          message: 'Wanx task succeeded but returned no video URL',
          recoverability: 'terminal',
          providerName: 'wanx',
          providerModel: task?.model,
          providerTaskId: taskId,
        };
      } else if (Array.isArray(outputRecord.choices)) {
        const content = this.readChoiceContent(data);
        result.output = {
          images: this.extractImagesFromContent(content, readString(usage, 'size')),
        };
      } else if (Array.isArray(outputRecord.results)) {
        const usageSize = readString(usage, 'size');
        const images: ImageOutput[] = [];
        for (const item of asArray(outputRecord.results)) {
          const url = readString(item, 'url');
          if (url) images.push(usageSize !== undefined ? { url, size: usageSize } : { url });
        }
        result.output = { images };
      }
    }

    if (status === 'FAILED') {
      const message = readString(output, 'message') || 'Wanx task failed';
      const error = upstreamFailure(message, {
        providerName: 'wanx',
        providerModel: task?.model,
        providerTaskId: taskId,
        fallbackCode: ErrorCode.WANX_ERROR,
        fallbackRecoverability: 'terminal',
      });
      result.error = error.toInfo();
    }

    return result;
  }

  private readChoiceContent(data: JsonRecord): unknown[] {
    const output = asRecord(data.output);
    const firstChoice = asRecord(asArray(output?.choices)[0]);
    const message = asRecord(firstChoice?.message);
    return asArray(message?.content);
  }

  private extractImagesFromContent(content: unknown[], size?: string): ImageOutput[] {
    const images: ImageOutput[] = [];
    for (const item of content) {
      const record = asRecord(item);
      const url = readString(record, 'image');
      if (url) images.push(size !== undefined ? { url, size } : { url });
    }
    return images;
  }

  private assertNoUpstreamCode(data: JsonRecord, providerModel?: string): void {
    const code = readString(data, 'code');
    if (!code) return;
    const message = readString(data, 'message') ?? code;
    throw upstreamFailure(message, {
      providerName: 'wanx',
      providerModel,
      fallbackCode: ErrorCode.WANX_ERROR,
      fallbackRecoverability: 'terminal',
    });
  }

  private requireCreatedTaskId(data: JsonRecord, providerModel: string): string {
    const taskId = readString(asRecord(data.output), 'task_id');
    if (taskId) return taskId;
    throw upstreamShapeError(
      data,
      'DashScope async task response {"output":{"task_id":"..."}}',
      { providerName: 'wanx', providerModel },
      'missing output.task_id',
    );
  }

  private usesVideoSynthesisEndpoint(model: string): boolean {
    return model.startsWith('wan2.7-') || model.startsWith('happyhorse-1.0-');
  }

  private isReferenceToVideoModel(model: string): boolean {
    return model === 'wan2.7-r2v' || model === 'happyhorse-1.0-r2v';
  }

  private isHappyHorseReferenceModel(model: string): boolean {
    return model === 'happyhorse-1.0-r2v';
  }

  private isVideoEditModel(model: string): boolean {
    return model === 'wan2.7-videoedit' || model === 'happyhorse-1.0-video-edit';
  }

  private isHappyHorseVideoEditModel(model: string): boolean {
    return model === 'happyhorse-1.0-video-edit';
  }

  private isQwenImageModel(model: string): boolean {
    return model.startsWith('qwen-image');
  }

  private resolveVideoRatio(task: ProviderTask): string {
    if (task.input.aspectRatio && ALLOWED_VIDEO_RATIOS.has(task.input.aspectRatio)) {
      return task.input.aspectRatio;
    }
    if (task.input.size) {
      const mapped = SIZE_TO_RATIO[task.input.size];
      if (mapped) return mapped;
    }
    return '16:9';
  }

  private resolveVideoResolution(task: ProviderTask): string {
    if (task.input.size) {
      const mapped = SIZE_TO_RESOLUTION[task.input.size];
      if (mapped) return mapped;
    }
    return '720P';
  }

  private resolveLegacyVideoAspectRatio(task: ProviderTask): string {
    if (task.input.aspectRatio) return task.input.aspectRatio;
    if (task.input.size) {
      const mapped = LEGACY_SIZE_TO_RATIO[task.input.size];
      if (mapped) return mapped;
    }
    return '16:9';
  }

  private resolveDefaultProviderModel(taskType: ProviderTask['type']): string {
    switch (taskType) {
      case ProviderTaskType.VIDEO_GENERATION:
        return this.defaultVideoModel;
      case ProviderTaskType.IMAGE_TO_VIDEO:
        return this.defaultI2vModel;
      case ProviderTaskType.VIDEO_TO_VIDEO:
        return 'wan2.7-videoedit';
      default:
        return this.defaultImageModel;
    }
  }

  private requiresVideoOutput(task?: ProviderTask): boolean {
    if (!task) return false;
    return (
      task.type === ProviderTaskType.VIDEO_GENERATION ||
      task.type === ProviderTaskType.IMAGE_TO_VIDEO ||
      task.type === ProviderTaskType.VIDEO_TO_VIDEO ||
      task.type === ProviderTaskType.COMPOSE_VIDEO
    );
  }

  private normalizeStatus(status: string): ProviderTaskStatus {
    switch (status.trim().toUpperCase()) {
      case 'PENDING':
      case 'QUEUED':
        return 'PENDING';
      case 'RUNNING':
      case 'PROCESSING':
        return 'RUNNING';
      case 'SUCCEEDED':
      case 'SUCCESS':
      case 'COMPLETED':
        return 'SUCCEEDED';
      case 'FAILED':
      case 'ERROR':
        return 'FAILED';
      case 'CANCELED':
      case 'CANCELLED':
        return 'CANCELED';
      default:
        return 'RUNNING';
    }
  }
}
