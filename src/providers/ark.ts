import type { ProviderRuntimeOptions } from '../core/contracts';
import { ErrorCode, ProviderError, upstreamFailure } from '../core/errors';
import { asArray, asRecord, readString } from '../core/json';
import { upstreamShapeError } from '../core/upstream-response';
import {
  ProviderTaskType,
  type AIProvider,
  type ImageOutput,
  type ProviderProcessOptions,
  type ProviderTask,
  type ProviderTaskQueryResult,
  type TaskProcessResult,
} from '../core/types';
import { buildMultimodalContent } from '../utils/build-multimodal-content';
import { BaseProvider, joinUrl } from './base';

type JsonRecord = Record<string, unknown>;

const SIZE_TO_ASPECT_RATIO: Readonly<Record<string, string>> = {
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

export interface ArkProviderOptions extends ProviderRuntimeOptions {
  /** Timeout for video task creation (default 120 seconds). */
  requestTimeoutMs?: number;
}

/** Volcengine Ark (Doubao / Seedance) adapter for images and asynchronous video. */
export class ArkProvider extends BaseProvider implements AIProvider {
  private readonly requestTimeoutMs: number;

  constructor(options: ArkProviderOptions) {
    super(options);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  }

  async process(
    task: ProviderTask,
    options?: ProviderProcessOptions,
  ): Promise<TaskProcessResult> {
    const providerName = options?.providerName ?? 'ark';
    const providerModel = this.providerModelFrom(task, options);
    try {
      const credential = this.requireApiKey('ark');
      if (!providerModel) {
        throw new ProviderError(ErrorCode.INVALID_INPUT, 'Ark requires a provider model', {
          recoverability: 'terminal',
          providerName,
        });
      }
      this.logInfo(`Ark processing task ${task.id}: type=${task.type}, model=${providerModel}`);

      switch (task.type) {
        case ProviderTaskType.IMAGE_GENERATION:
        case ProviderTaskType.IMAGE_TO_IMAGE:
          return {
            output: {
              images: await this.generateImage(task, providerModel, credential, options),
            },
          };
        case ProviderTaskType.VIDEO_GENERATION:
        case ProviderTaskType.IMAGE_TO_VIDEO:
        case ProviderTaskType.VIDEO_TO_VIDEO:
          return {
            providerTaskId: await this.createVideoTask(task, providerModel, credential, options),
          };
        default:
          throw this.unsupportedTask('ark', task);
      }
    } catch (error) {
      this.logError(`Ark task ${task.id} failed`);
      return this.toErrorResult(error, {
        providerName,
        providerModel,
        fallbackCode: ErrorCode.ARK_ERROR,
      });
    }
  }

  async queryStatus(
    providerTaskId: string,
    task?: ProviderTask,
  ): Promise<ProviderTaskQueryResult> {
    try {
      const credential = this.requireApiKey('ark');
      const response = await this.requestJson<JsonRecord>(
        'ark',
        task?.model,
        this.url(credential.baseUrl, `/contents/generations/tasks/${encodeURIComponent(providerTaskId)}`),
        {
          method: 'GET',
          headers: this.jsonHeaders(credential.apiKey),
          expectation: 'Ark task status JSON',
          structureHint: 'not an Ark generation task response',
        },
      );

      const status = this.mapStatus(readString(response, 'status'));
      if (status === 'SUCCEEDED') {
        return {
          status,
          output: {
            video: {
              url: this.extractVideoUrl(response, task, providerTaskId),
              duration: task?.input.duration ?? 5,
              size: task?.input.resolution || '720p',
            },
          },
        };
      }
      if (status === 'FAILED') {
        const message = this.extractErrorMessage(response);
        const error = upstreamFailure(message, {
          providerName: 'ark',
          providerModel: task?.model,
          providerTaskId,
          fallbackCode: ErrorCode.ARK_ERROR,
        });
        return { status, error: error.toInfo() };
      }
      return { status };
    } catch (error) {
      throw this.normalizeError(error, {
        providerName: 'ark',
        providerModel: task?.model,
        fallbackCode: ErrorCode.ARK_ERROR,
      });
    }
  }

  async cancel(providerTaskId: string, task?: ProviderTask): Promise<boolean> {
    try {
      const credential = this.requireApiKey('ark');
      await this.requestJson<JsonRecord>(
        'ark',
        task?.model,
        this.url(credential.baseUrl, `/contents/generations/tasks/${encodeURIComponent(providerTaskId)}`),
        { method: 'DELETE', headers: this.jsonHeaders(credential.apiKey) },
      );
      return true;
    } catch (error) {
      this.logError(`Ark cancel failed for ${providerTaskId}: ${this.messageOf(error)}`);
      return false;
    }
  }

  private async generateImage(
    task: ProviderTask,
    providerModel: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<ImageOutput[]> {
    const payload: Record<string, unknown> = {
      model: providerModel,
      prompt: task.input.prompt || '',
      response_format: 'url',
      size: task.input.size || '1024x1024',
      watermark: task.input.watermark ?? true,
    };

    const referenceImages = [task.input.imageUrl, ...(task.input.imageUrls ?? [])]
      .filter((url): url is string => Boolean(url?.trim()))
      .map((url) => url.trim());
    if (referenceImages.length > 0) {
      payload.image_urls = referenceImages;
    }

    const response = await this.requestJson<JsonRecord>(
      'ark',
      providerModel,
      this.url(credential.baseUrl, '/images/generations'),
      {
        method: 'POST',
        headers: this.jsonHeaders(credential.apiKey),
        body: JSON.stringify(payload),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        expectation: 'Ark image generation JSON',
        structureHint: 'not an Ark image generation response',
      },
    );

    const images = this.extractImageUrls(response);
    if (images.length === 0) {
      throw upstreamShapeError(
        response,
        'Ark image generation response with data[].url',
        { providerName: 'ark', providerModel },
        'missing image URLs',
      );
    }
    return images.map((url) => ({ url, size: task.input.size }));
  }

  private async createVideoTask(
    task: ProviderTask,
    providerModel: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<string> {
    const prompt = this.buildVideoPrompt(task);
    const parts = buildMultimodalContent({ ...task.input, prompt }, { imageLimit: 0 });
    const content: Array<Record<string, unknown>> = parts.map((part) => {
      switch (part.type) {
        case 'text':
          return { type: 'text', text: part.text };
        case 'image_url':
          return { type: 'image_url', image_url: { url: part.url }, role: part.role };
        case 'video_url':
          return { type: 'video_url', video_url: { url: part.url }, role: part.role };
        case 'audio_url':
          return { type: 'audio_url', audio_url: { url: part.url }, role: part.role };
      }
    });

    const payload: Record<string, unknown> = { model: providerModel, content };
    const ratio = this.resolveAspectRatio(task);
    if (ratio) payload.ratio = ratio;
    if (task.input.duration) payload.duration = task.input.duration;
    payload.watermark = task.input.watermark ?? true;
    if (task.input.generateAudio) payload.generate_audio = true;

    const response = await this.requestJson<JsonRecord>(
      'ark',
      providerModel,
      this.url(credential.baseUrl, '/contents/generations/tasks'),
      {
        method: 'POST',
        headers: this.jsonHeaders(credential.apiKey),
        body: JSON.stringify(payload),
        timeout: this.requestTimeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        expectation: 'Ark video task creation JSON',
        structureHint: 'missing task id',
      },
    );

    const taskId = readString(response, 'id', 'task_id');
    if (!taskId) {
      throw upstreamShapeError(
        response,
        'Ark video task creation response with id / task_id',
        { providerName: 'ark', providerModel },
        'missing id / task_id',
      );
    }
    return taskId;
  }

  private buildVideoPrompt(task: ProviderTask): string {
    const prompt = task.input.prompt?.trim() ?? '';
    const flags: string[] = [];
    if (!/(?:^|\s)--dur(?:ation)?\s+/i.test(prompt)) {
      flags.push(`--dur ${task.input.duration ?? 5}`);
    }
    const ratio = this.resolveAspectRatio(task);
    if (ratio && !/(?:^|\s)--ratio\s+/i.test(prompt)) {
      flags.push(`--ratio ${ratio}`);
    }
    if (!/(?:^|\s)--watermark\s+/i.test(prompt)) {
      flags.push(`--watermark ${task.input.watermark ?? true}`);
    }
    return [prompt, ...flags].filter(Boolean).join(' ').trim();
  }

  private resolveAspectRatio(task: ProviderTask): string | undefined {
    const direct = task.input.aspectRatio?.trim();
    if (direct) return direct;
    return task.input.size ? SIZE_TO_ASPECT_RATIO[task.input.size.trim()] : undefined;
  }

  private jsonHeaders(apiKey: string): Record<string, string> {
    return { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  }

  private extractImageUrls(response: JsonRecord): string[] {
    const directData = asArray(response.data);
    if (directData.length > 0) {
      return directData
        .map((item) => readString(item, 'url'))
        .filter((url): url is string => Boolean(url));
    }
    const nested = asRecord(response.output);
    return asArray(nested?.data)
      .map((item) => readString(item, 'url'))
      .filter((url): url is string => Boolean(url));
  }

  private extractVideoUrl(
    response: JsonRecord,
    task: ProviderTask | undefined,
    providerTaskId: string,
  ): string {
    const objectContent = asRecord(response.content);
    const objectContentUrl =
      readString(objectContent, 'video_url', 'url') ||
      readString(asRecord(objectContent?.video_url), 'url');
    if (objectContentUrl) return objectContentUrl;

    for (const item of asArray(response.content)) {
      const record = asRecord(item);
      const videoUrl = readString(record?.video_url, 'url');
      if (videoUrl) return videoUrl;
      const directUrl = readString(record, 'url');
      if (directUrl) return directUrl;
    }

    const output = asRecord(response.output);
    const outputUrl = readString(output?.video_url, 'url') || readString(output, 'url', 'video_url');
    if (outputUrl) return outputUrl;

    throw new ProviderError(
      ErrorCode.PROVIDER_INVALID_OUTPUT,
      'Ark video task succeeded but no video_url was returned',
      {
        recoverability: 'terminal',
        providerName: 'ark',
        providerModel: task?.model,
        providerTaskId,
      },
    );
  }

  private extractErrorMessage(response: JsonRecord): string {
    return (
      readString(response.error, 'message') ||
      readString(response, 'message') ||
      'Ark task failed'
    );
  }

  private mapStatus(status?: string): ProviderTaskQueryResult['status'] {
    switch (status?.toLowerCase()) {
      case 'queued':
      case 'pending':
        return 'PENDING';
      case 'running':
      case 'processing':
      case 'in_progress':
        return 'RUNNING';
      case 'succeeded':
      case 'success':
      case 'completed':
        return 'SUCCEEDED';
      case 'failed':
      case 'error':
        return 'FAILED';
      case 'cancelled':
      case 'canceled':
        return 'CANCELED';
      default:
        return 'RUNNING';
    }
  }

  private url(baseUrl: string, path: string): string {
    return joinUrl(baseUrl, path);
  }

  private messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
