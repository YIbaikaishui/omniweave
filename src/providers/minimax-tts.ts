import type { ProviderRuntimeOptions } from '../core/contracts';
import { ErrorCode, ProviderError, upstreamFailure } from '../core/errors';
import { asRecord, readNumber, readString } from '../core/json';
import { upstreamShapeError } from '../core/upstream-response';
import {
  ProviderTaskType,
  type AIProvider,
  type ProviderProcessOptions,
  type ProviderTask,
  type TaskProcessResult,
} from '../core/types';
import { BaseProvider } from './base';

export interface MiniMaxTtsOutput {
  audio_url: string;
  duration: number;
  format: string;
}

export interface MiniMaxTtsParams {
  text: string;
  voice?: string;
  model?: string;
  speed?: number;
  pitch?: number;
  volume?: number;
  signal?: AbortSignal;
}

export interface MiniMaxTtsProviderOptions extends ProviderRuntimeOptions {
  defaultModel?: string;
  defaultVoice?: string;
}

export const DEFAULT_MINIMAX_TTS_MODEL = 'speech-02-hd';
export const DEFAULT_MINIMAX_VOICE = 'female-tianmei';

/** Builds the T2A endpoint without duplicating a trailing `/v1` path segment. */
export function buildMiniMaxT2aUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  return /\/v1$/i.test(base) ? `${base}/t2a` : `${base}/v1/t2a`;
}

/**
 * MiniMax text-to-speech adapter.
 *
 * Implements the generic {@link AIProvider} contract for `TEXT_TO_SPEECH` tasks and
 * also exposes the legacy {@link textToSpeech} convenience method. Audio is returned
 * synchronously as MP3 (streaming is not supported).
 */
export class MiniMaxTtsProvider extends BaseProvider implements AIProvider {
  private readonly defaultModel: string;
  private readonly defaultVoice: string;

  constructor(options: MiniMaxTtsProviderOptions) {
    super(options);
    this.defaultModel = options.defaultModel?.trim() || DEFAULT_MINIMAX_TTS_MODEL;
    this.defaultVoice = options.defaultVoice?.trim() || DEFAULT_MINIMAX_VOICE;
  }

  async process(
    task: ProviderTask,
    options?: ProviderProcessOptions,
  ): Promise<TaskProcessResult> {
    const providerName = options?.providerName ?? 'minimax';
    const miniMaxOptions = task.input.providerOptions?.minimax;
    const providerModel =
      options?.providerModel?.trim() ||
      miniMaxOptions?.model?.trim() ||
      task.model ||
      this.defaultModel;
    try {
      if (task.type !== ProviderTaskType.TEXT_TO_SPEECH) {
        throw this.unsupportedTask('minimax', task);
      }
      const audio = await this.synthesize({
        text: task.input.prompt ?? '',
        model: providerModel,
        ...(miniMaxOptions?.voice !== undefined ? { voice: miniMaxOptions.voice } : {}),
        ...(miniMaxOptions?.speed !== undefined ? { speed: miniMaxOptions.speed } : {}),
        ...(miniMaxOptions?.pitch !== undefined ? { pitch: miniMaxOptions.pitch } : {}),
        ...(miniMaxOptions?.volume !== undefined ? { volume: miniMaxOptions.volume } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      });
      return {
        output: {
          audio: {
            url: audio.audio_url,
            duration: audio.duration,
            format: audio.format,
          },
        },
      };
    } catch (error) {
      this.logError(`MiniMax TTS task ${task.id} failed`);
      return this.toErrorResult(error, {
        providerName,
        providerModel,
        fallbackCode: ErrorCode.MINIMAX_ERROR,
      });
    }
  }

  /**
   * Synchronous text-to-speech helper.
   * Throws {@link ProviderError} on failure; use {@link process} for error results.
   */
  async textToSpeech(params: MiniMaxTtsParams): Promise<MiniMaxTtsOutput> {
    return this.synthesize({
      ...params,
      model: params.model?.trim() || this.defaultModel,
    });
  }

  private async synthesize(params: MiniMaxTtsParams): Promise<MiniMaxTtsOutput> {
    const text = params.text.trim();
    if (!text) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'TTS text must not be empty', {
        recoverability: 'terminal',
        providerName: 'minimax',
        providerModel: params.model,
      });
    }

    const model = params.model?.trim() || this.defaultModel;
    const credential = this.requireApiKey('minimax');
    if (!credential.baseUrl) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'MiniMax base URL is not configured', {
        recoverability: 'terminal',
        providerName: 'minimax',
        providerModel: model,
      });
    }

    const voiceId = params.voice?.trim() || this.defaultVoice;
    const requestBody = {
      model,
      text,
      stream: false,
      voice_setting: {
        voice_id: voiceId,
        speed: params.speed ?? 1.0,
        pitch: params.pitch ?? 0,
        volume: params.volume ?? 1.0,
        latency: 'normal',
      },
      audio_setting: {
        audio_format: 'mp3',
        sample_rate: 32000,
        bitrate: 128,
      },
    };

    this.logInfo(`MiniMax TTS: model=${model}, voice=${voiceId}, textLength=${text.length}`);

    const response = await this.requestJson<Record<string, unknown>>(
      'minimax',
      model,
      buildMiniMaxT2aUrl(credential.baseUrl),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${credential.apiKey}`,
        },
        body: JSON.stringify(requestBody),
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        expectation: 'MiniMax T2A JSON response',
        structureHint: 'not a MiniMax T2A response',
      },
    );

    const context = { providerName: 'minimax', providerModel: model };
    if (typeof response.code !== 'number') {
      throw upstreamShapeError(
        response,
        'MiniMax T2A response with numeric code',
        context,
        'missing numeric code',
      );
    }

    if (response.code !== 0) {
      const message = `MiniMax TTS error: ${readString(response, 'msg') ?? response.code}`;
      throw upstreamFailure(message, {
        ...context,
        fallbackCode: ErrorCode.MINIMAX_ERROR,
        fallbackRecoverability: 'terminal',
      });
    }

    const data = asRecord(response.data);
    const audioUrl = readString(data, 'audio_url', 'audio_file');
    if (!audioUrl) {
      throw upstreamShapeError(
        response,
        'MiniMax T2A response {"code":0,"data":{"audio_url":"..."}}',
        context,
        'missing data.audio_url / audio_file',
      );
    }

    return {
      audio_url: audioUrl,
      duration: readNumber(data, 'duration') ?? 0,
      format: 'mp3',
    };
  }
}
