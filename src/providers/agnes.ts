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
import { BaseProvider, joinUrl } from './base';

type JsonRecord = Record<string, unknown>;

export interface AgnesProviderOptions extends ProviderRuntimeOptions {
  /** Timeout for image/video creation requests (default 120 seconds). */
  requestTimeoutMs?: number;
}

/** Agnes API Hub adapter for synchronous images and asynchronous video tasks. */
export class AgnesProvider extends BaseProvider implements AIProvider {
  private readonly requestTimeoutMs: number;

  constructor(options: AgnesProviderOptions) {
    super(options);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  }

  async process(
    task: ProviderTask,
    options?: ProviderProcessOptions,
  ): Promise<TaskProcessResult> {
    const providerName = options?.providerName ?? 'agnes';
    const providerModel = this.providerModelFrom(task, options);
    try {
      const credential = this.requireApiKey('agnes');
      this.logInfo(`Agnes processing task ${task.id}: type=${task.type}, model=${providerModel}`);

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
          return {
            providerTaskId: await this.createVideoTask(task, providerModel, credential, options),
          };
        default:
          throw this.unsupportedTask('agnes', task);
      }
    } catch (error) {
      this.logError(`Agnes task ${task.id} failed`);
      return this.toErrorResult(error, {
        providerName,
        providerModel,
        fallbackCode: ErrorCode.AGNES_ERROR,
      });
    }
  }

  async queryStatus(
    providerTaskId: string,
    task?: ProviderTask,
  ): Promise<ProviderTaskQueryResult> {
    try {
      const credential = this.requireApiKey('agnes');
      const response = await this.requestJson<JsonRecord>(
        'agnes',
        task?.model,
        joinUrl(credential.baseUrl, `/video/tasks/${encodeURIComponent(providerTaskId)}`),
        {
          method: 'GET',
          headers: this.authHeaders(credential.apiKey),
          expectation: 'Agnes task status JSON',
          structureHint: 'not an Agnes video task response',
        },
      );

      const payload = this.extractPayload(response);
      const rawStatus = readString(payload, 'status', 'task_status');
      if (!rawStatus) {
        throw upstreamShapeError(
          response,
          'Agnes task status response with status / task_status',
          { providerName: 'agnes', providerModel: task?.model },
          'missing status / task_status',
        );
      }
      const status = this.mapStatus(rawStatus);

      if (status === 'SUCCEEDED') {
        const videoUrl = this.extractVideoUrl(payload) ?? this.extractVideoUrl(response);
        if (!videoUrl) {
          throw new ProviderError(
            ErrorCode.PROVIDER_INVALID_OUTPUT,
            'Agnes video task succeeded but no video URL was returned',
            {
              recoverability: 'terminal',
              providerName: 'agnes',
              providerModel: task?.model,
              providerTaskId,
            },
          );
        }
        return {
          status,
          output: {
            video: {
              url: videoUrl,
              duration: task?.input.duration ?? 5,
              size: task?.input.resolution || '720p',
            },
          },
        };
      }

      if (status === 'FAILED') {
        const message = readString(payload, 'reason', 'message') || 'Agnes video generation failed';
        const error = upstreamFailure(message, {
          providerName: 'agnes',
          providerModel: task?.model,
          providerTaskId,
          fallbackCode: ErrorCode.AGNES_ERROR,
        });
        return { status, error: error.toInfo() };
      }

      return { status };
    } catch (error) {
      // Query errors must propagate: swallowing them as RUNNING hides persistent failures.
      throw this.normalizeError(error, {
        providerName: 'agnes',
        providerModel: task?.model,
        fallbackCode: ErrorCode.AGNES_ERROR,
      });
    }
  }

  async cancel(providerTaskId: string, task?: ProviderTask): Promise<boolean> {
    try {
      const credential = this.requireApiKey('agnes');
      await this.requestJson<JsonRecord>(
        'agnes',
        task?.model,
        joinUrl(credential.baseUrl, `/video/tasks/${encodeURIComponent(providerTaskId)}`),
        { method: 'DELETE', headers: this.authHeaders(credential.apiKey) },
      );
      return true;
    } catch (error) {
      this.logError(
        `Agnes cancel failed for ${providerTaskId}: ${error instanceof Error ? error.message : String(error)}`,
      );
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
      n: task.input.n || 1,
      size: task.input.size || '1024x1024',
    };

    const referenceImages = [task.input.imageUrl, ...(task.input.imageUrls ?? [])].filter(
      (url): url is string => Boolean(url?.trim()),
    );
    const firstReference = referenceImages[0];
    if (firstReference) {
      payload.extra_body = { image: firstReference.trim() };
    }

    const response = await this.requestJson<JsonRecord>(
      'agnes',
      providerModel,
      joinUrl(credential.baseUrl, '/images/generations'),
      {
        method: 'POST',
        headers: { ...this.authHeaders(credential.apiKey), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeout: this.requestTimeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        expectation: 'Agnes image generation JSON',
        structureHint: 'not an Agnes image response',
      },
    );

    const images = this.extractImageUrls(response);
    if (images.length === 0) {
      throw upstreamShapeError(
        response,
        'Agnes image generation response with data[].url',
        { providerName: 'agnes', providerModel },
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
    const payload: Record<string, unknown> = {
      model: providerModel,
      prompt: task.input.prompt || '',
    };
    const imageUrl = task.input.imageUrl?.trim() || task.input.imageUrls?.[0]?.trim();
    if (imageUrl) payload.image_url = imageUrl;
    if (task.input.duration) payload.duration = task.input.duration;
    if (task.input.size) payload.size = task.input.size;

    const response = await this.requestJson<JsonRecord>(
      'agnes',
      providerModel,
      joinUrl(credential.baseUrl, '/video/tasks'),
      {
        method: 'POST',
        headers: { ...this.authHeaders(credential.apiKey), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeout: this.requestTimeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        expectation: 'Agnes video task creation JSON',
        structureHint: 'missing task id',
      },
    );

    const nested = this.asRecord(response.data);
    const taskId =
      readString(nested, 'id', 'task_id', 'taskId') ??
      readString(response, 'id', 'task_id', 'taskId');
    if (!taskId) {
      throw upstreamShapeError(
        response,
        'Agnes video task creation response with id / task_id',
        { providerName: 'agnes', providerModel },
        'missing id / task_id',
      );
    }
    return taskId;
  }

  private extractImageUrls(response: JsonRecord): string[] {
    const data = asArray(response.data);
    if (data.length > 0) {
      const urls = data
        .map((item) => readString(item, 'url'))
        .filter((url): url is string => Boolean(url));
      if (urls.length > 0) return urls;
    }
    const output = this.asRecord(response.output);
    return asArray(output?.data)
      .map((item) => readString(item, 'url'))
      .filter((url): url is string => Boolean(url));
  }

  private extractVideoUrl(payload: JsonRecord): string | undefined {
    const direct = readString(payload, 'output_url', 'video_url', 'result_url');
    if (direct) return direct;
    const output = this.asRecord(payload.output);
    return readString(output, 'output_url', 'video_url', 'result_url');
  }

  private extractPayload(response: JsonRecord): JsonRecord {
    return this.asRecord(response.data) ?? response;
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
      case 'done':
        return 'SUCCEEDED';
      case 'failed':
      case 'error':
      case 'cancelled':
      case 'canceled':
        return 'FAILED';
      default:
        return 'RUNNING';
    }
  }

  private authHeaders(apiKey: string): Record<string, string> {
    return { Authorization: `Bearer ${apiKey}` };
  }

  private asRecord(value: unknown): JsonRecord | null {
    return asRecord(value);
  }
}
