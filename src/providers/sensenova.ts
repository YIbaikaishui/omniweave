import type { ProviderRuntimeOptions } from '../core/contracts';
import { ErrorCode, ProviderError } from '../core/errors';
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

export interface SensenovaProviderOptions extends ProviderRuntimeOptions {
  /** Timeout for image generation requests (default 120 seconds). */
  requestTimeoutMs?: number;
}

/** SenseNova U1 Fast adapter. This provider is synchronous and image-only. */
export class SensenovaProvider extends BaseProvider implements AIProvider {
  private readonly requestTimeoutMs: number;

  constructor(options: SensenovaProviderOptions) {
    super(options);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  }

  async process(
    task: ProviderTask,
    options?: ProviderProcessOptions,
  ): Promise<TaskProcessResult> {
    const providerName = options?.providerName ?? 'sensenova';
    const providerModel = this.providerModelFrom(task, options);
    try {
      const credential = this.requireApiKey('sensenova');
      this.logInfo(`SenseNova processing task ${task.id}: type=${task.type}, model=${providerModel}`);

      switch (task.type) {
        case ProviderTaskType.IMAGE_GENERATION:
        case ProviderTaskType.IMAGE_TO_IMAGE:
          return {
            output: { images: await this.generateImage(task, providerModel, credential, options) },
          };
        default:
          throw this.unsupportedTask('sensenova', task);
      }
    } catch (error) {
      this.logError(`SenseNova task ${task.id} failed`);
      return this.toErrorResult(error, {
        providerName,
        providerModel,
        fallbackCode: ErrorCode.SENSENOVA_ERROR,
      });
    }
  }

  /**
   * SenseNova image generation is synchronous: results are returned by `process`
   * and no remote task exists to poll. Calling this is an explicit error.
   */
  async queryStatus(providerTaskId: string, task?: ProviderTask): Promise<ProviderTaskQueryResult> {
    throw new ProviderError(
      ErrorCode.UNSUPPORTED_OPERATION,
      'SenseNova is a synchronous image provider; queryStatus is not supported',
      {
        recoverability: 'terminal',
        providerName: 'sensenova',
        providerModel: task?.model,
        providerTaskId,
      },
    );
  }

  async cancel(_providerTaskId: string): Promise<boolean> {
    return false;
  }

  private async generateImage(
    task: ProviderTask,
    providerModel: string,
    credential: { apiKey: string; baseUrl: string },
    options?: ProviderProcessOptions,
  ): Promise<ImageOutput[]> {
    const payload: JsonRecord = {
      model: providerModel,
      prompt: task.input.prompt || '',
      n: task.input.n || 1,
      size: task.input.size || '2752x1536',
    };

    const response = await this.requestJson<JsonRecord>(
      'sensenova',
      providerModel,
      joinUrl(credential.baseUrl, '/images/generations'),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credential.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        timeout: this.requestTimeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        expectation: 'SenseNova image generation JSON',
        structureHint: 'not a SenseNova image response',
      },
    );

    const data = asArray(response.data);
    if (data.length === 0) {
      throw upstreamShapeError(
        response,
        'SenseNova image generation response with data[]',
        { providerName: 'sensenova', providerModel },
        'missing data',
      );
    }

    const images: ImageOutput[] = [];
    for (const item of data) {
      const record = asRecord(item);
      const url = readString(record, 'url', 'b64_json');
      if (!url || url.startsWith('data:image')) continue;
      const size = readString(record, 'size', 'dimensions');
      images.push(size !== undefined ? { url, size } : { url });
    }

    if (images.length === 0) {
      throw upstreamShapeError(
        response,
        'SenseNova image generation response with data[].url',
        { providerName: 'sensenova', providerModel },
        'missing image URLs',
      );
    }
    return images;
  }
}
