import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MINIMAX_TTS_MODEL,
  DEFAULT_MINIMAX_VOICE,
  ErrorCode,
  LlmUpstreamResponseError,
  MiniMaxTtsProvider,
  ProviderTaskType,
  buildMiniMaxT2aUrl,
  type FetchLike,
  type MiniMaxTtsProviderOptions,
  type ProviderTask,
} from '../../src/index';
import { createMockFetch, type MockFetchResponse } from '../../src/testing/index';
import { createCredentials, providerOptions } from '../helpers';
import { ERROR_CONTRACT_CASES, hangingFetch } from '../provider-error-cases';

function createProvider(mock: FetchLike | undefined, extra: Partial<MiniMaxTtsProviderOptions> = {}) {
  return new MiniMaxTtsProvider(
    providerOptions({
      ...(mock ? { fetch: mock } : {}),
      timeoutMs: 20,
      ...extra,
    }),
  );
}

const ttsTask: ProviderTask = {
  id: 'tts-1',
  type: ProviderTaskType.TEXT_TO_SPEECH,
  model: 'speech-02-hd',
  input: { prompt: 'Hello from omniweave.' },
};

const TTS_SUCCESS: MockFetchResponse = {
  body: {
    code: 0,
    msg: 'success',
    data: { audio_url: 'https://cdn.example.com/tts.mp3', duration: 3 },
  },
};

describe('MiniMaxTtsProvider: textToSpeech', () => {
  it('synthesizes speech with documented defaults and returns audio metadata', async () => {
    const mock = createMockFetch([TTS_SUCCESS]);
    const result = await createProvider(mock).textToSpeech({ text: '  Hello from omniweave.  ' });

    expect(result).toEqual({
      audio_url: 'https://cdn.example.com/tts.mp3',
      duration: 3,
      format: 'mp3',
    });
    expect(mock.calls[0]).toMatchObject({
      url: 'https://minimax.example/v1/t2a',
      method: 'POST',
      headers: { authorization: 'Bearer minimax-key', 'content-type': 'application/json' },
    });
    expect(JSON.parse(String(mock.calls[0]?.body))).toEqual({
      model: DEFAULT_MINIMAX_TTS_MODEL,
      text: 'Hello from omniweave.',
      stream: false,
      voice_setting: {
        voice_id: DEFAULT_MINIMAX_VOICE,
        speed: 1,
        pitch: 0,
        volume: 1,
        latency: 'normal',
      },
      audio_setting: {
        audio_format: 'mp3',
        sample_rate: 32000,
        bitrate: 128,
      },
    });
  });

  it('honours voice, model, speed, pitch and volume parameters', async () => {
    const mock = createMockFetch([TTS_SUCCESS]);
    const provider = createProvider(mock, { defaultVoice: 'custom-default' });
    await provider.textToSpeech({
      text: 'Hi',
      model: 'speech-custom',
      voice: 'voice-1',
      speed: 1.2,
      pitch: 2,
      volume: 0.5,
    });
    const body = JSON.parse(String(mock.calls[0]?.body)) as {
      model: string;
      voice_setting: Record<string, unknown>;
    };
    expect(body.model).toBe('speech-custom');
    expect(body.voice_setting).toEqual({
      voice_id: 'voice-1',
      speed: 1.2,
      pitch: 2,
      volume: 0.5,
      latency: 'normal',
    });
  });

  it('falls back to audio_file and tolerates missing or string durations', async () => {
    const mock = createMockFetch([
      { body: { code: 0, data: { audio_file: 'https://cdn.example.com/file.mp3', duration: '4.5' } } },
      { body: { code: 0, data: { audio_url: 'https://cdn.example.com/no-duration.mp3' } } },
    ]);
    const provider = createProvider(mock);
    await expect(provider.textToSpeech({ text: 'one' })).resolves.toEqual({
      audio_url: 'https://cdn.example.com/file.mp3',
      duration: 4.5,
      format: 'mp3',
    });
    await expect(provider.textToSpeech({ text: 'two' })).resolves.toEqual({
      audio_url: 'https://cdn.example.com/no-duration.mp3',
      duration: 0,
      format: 'mp3',
    });
  });

  it('validates empty text, missing credentials and missing base URL', async () => {
    const provider = createProvider(createMockFetch([TTS_SUCCESS]));
    await expect(provider.textToSpeech({ text: '   ' })).rejects.toMatchObject({
      code: ErrorCode.INVALID_INPUT,
      recoverability: 'terminal',
    });

    const noKey = new MiniMaxTtsProvider(
      providerOptions({ credentials: createCredentials({ minimax: { apiKey: '' } }) }),
    );
    await expect(noKey.textToSpeech({ text: 'hi' })).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
      recoverability: 'terminal',
    });

    const noBaseUrl = new MiniMaxTtsProvider(
      providerOptions({
        credentials: { resolve: () => ({ apiKey: 'key', baseUrl: '' }) },
      }),
    );
    await expect(noBaseUrl.textToSpeech({ text: 'hi' })).rejects.toMatchObject({
      code: ErrorCode.INVALID_INPUT,
      message: expect.stringContaining('base URL'),
    });
  });

  it('maps non-zero MiniMax codes to typed errors', async () => {
    const moderation = createMockFetch([
      { body: { code: 1004, msg: 'sensitive content detected' } },
    ]);
    await expect(createProvider(moderation).textToSpeech({ text: 'x' })).rejects.toMatchObject({
      code: ErrorCode.CONTENT_REJECTED,
      recoverability: 'terminal',
    });

    const generic = createMockFetch([{ body: { code: 1001, msg: 'internal error' } }]);
    try {
      await createProvider(generic).textToSpeech({ text: 'x' });
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({
        code: ErrorCode.MINIMAX_ERROR,
        recoverability: 'terminal',
        message: 'MiniMax TTS error: internal error',
      });
    }

    const noMessage = createMockFetch([{ body: { code: 1002 } }]);
    await expect(createProvider(noMessage).textToSpeech({ text: 'x' })).rejects.toThrowError(
      /1002/,
    );
  });

  it('raises readable errors for malformed 2xx payloads', async () => {
    const cases: Array<[MockFetchResponse, RegExp]> = [
      [{ body: {} }, /missing numeric code/],
      [{ body: { code: 0, msg: 'ok', data: {} } }, /missing data\.audio_url/],
      [{ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html>gateway</html>' }, /HTML/],
      [{ status: 200, contentType: 'application/json', body: 'null' }, /JSON null/],
      [{ status: 200, contentType: 'application/json', body: '' }, /empty/],
    ];
    for (const [response, pattern] of cases) {
      const error = await createProvider(createMockFetch([response]))
        .textToSpeech({ text: 'x' })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LlmUpstreamResponseError);
      const readable = error as LlmUpstreamResponseError;
      expect(readable.code).toBe(ErrorCode.UPSTREAM_RESPONSE_INVALID);
      expect(readable.recoverability).toBe('terminal');
      expect(readable.message).toContain('minimax');
      expect(readable.message).toMatch(/HTTP 200/);
      expect(readable.message).toContain('content-type=');
      expect(readable.message).toContain('first 80 bytes=');
      expect(readable.message).toMatch(pattern);
    }
  });
});

describe('MiniMaxTtsProvider: AIProvider process', () => {
  it('returns TTS audio in the unified ProviderTaskOutput under output.audio', async () => {
    const mock = createMockFetch([TTS_SUCCESS]);
    const result = await createProvider(mock).process(ttsTask, { providerModel: 'speech-02-hd' });
    expect(result.error).toBeUndefined();
    expect(result.output).toEqual({
      audio: { url: 'https://cdn.example.com/tts.mp3', duration: 3, format: 'mp3' },
    });
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({ model: 'speech-02-hd' });
  });

  it('uses task.model and providerOptions.minimax overrides', async () => {
    const mock = createMockFetch([TTS_SUCCESS, TTS_SUCCESS, TTS_SUCCESS]);
    const provider = createProvider(mock, { defaultModel: 'fallback-model' });

    await provider.process(ttsTask);
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({ model: 'speech-02-hd' });

    await provider.process({
      ...ttsTask,
      model: '',
      input: {
        prompt: 'Hi',
        providerOptions: { minimax: { model: 'option-model', voice: 'option-voice', speed: 1.5 } },
      },
    });
    const optionBody = JSON.parse(String(mock.calls[1]?.body)) as {
      model: string;
      voice_setting: Record<string, unknown>;
    };
    expect(optionBody.model).toBe('option-model');
    expect(optionBody.voice_setting).toMatchObject({ voice_id: 'option-voice', speed: 1.5 });

    await provider.process(
      { ...ttsTask, model: '', input: { prompt: 'Hi' } },
      { providerModel: '' },
    );
    expect(JSON.parse(String(mock.calls[2]?.body))).toMatchObject({ model: 'fallback-model' });
  });

  it('returns error results for empty text, unsupported tasks and missing keys', async () => {
    const provider = createProvider(createMockFetch([TTS_SUCCESS]));
    const empty = await provider.process({ ...ttsTask, input: { prompt: '  ' } });
    expect(empty.error).toMatchObject({ code: ErrorCode.INVALID_INPUT, recoverability: 'terminal' });

    const unsupported = await provider.process({
      id: 'x',
      type: ProviderTaskType.IMAGE_GENERATION,
      model: 'speech-02-hd',
      input: { prompt: 'hi' },
    });
    expect(unsupported.error).toMatchObject({
      code: ErrorCode.UNSUPPORTED_TASK,
      recoverability: 'terminal',
    });

    const noKey = new MiniMaxTtsProvider(
      providerOptions({ credentials: createCredentials({ minimax: { apiKey: '' } }) }),
    );
    const missing = await noKey.process(ttsTask);
    expect(missing.error).toMatchObject({
      code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
      recoverability: 'terminal',
    });
  });

  it('returns readable error info for malformed payloads during process()', async () => {
    const result = await createProvider(createMockFetch([{ body: { code: 0, data: {} } }])).process(
      ttsTask,
    );
    expect(result.output).toBeUndefined();
    expect(result.error).toMatchObject({
      code: ErrorCode.UPSTREAM_RESPONSE_INVALID,
      recoverability: 'terminal',
      providerName: 'minimax',
    });
    expect(result.error?.message).toContain('HTTP 200');
  });
});

describe('MiniMaxTtsProvider: URL helper', () => {
  it('builds the T2A URL without duplicating /v1', () => {
    expect(buildMiniMaxT2aUrl('https://api.minimax.chat/v1')).toBe(
      'https://api.minimax.chat/v1/t2a',
    );
    expect(buildMiniMaxT2aUrl('https://api.minimax.chat/v1/')).toBe(
      'https://api.minimax.chat/v1/t2a',
    );
    expect(buildMiniMaxT2aUrl('https://minimax.example')).toBe('https://minimax.example/v1/t2a');
    expect(buildMiniMaxT2aUrl('https://minimax.example/proxy/')).toBe(
      'https://minimax.example/proxy/v1/t2a',
    );
  });
});

describe('MiniMaxTtsProvider: error contract (10 classes)', () => {
  it.each(ERROR_CONTRACT_CASES)('$label -> $expectedCode ($expectedRecoverability)', async (testCase) => {
    const fetchImpl = testCase.timeout
      ? hangingFetch
      : createMockFetch([testCase.response ?? { body: {} }]);
    const provider = createProvider(fetchImpl, {
      retry: { maxRetries: testCase.timeout ? 0 : 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
    });
    const result = await provider.process(ttsTask, { providerModel: 'speech-02-hd' });
    expect(result.error).toMatchObject({
      code: testCase.expectedCode,
      recoverability: testCase.expectedRecoverability,
      providerName: 'minimax',
    });
    expect(result.output).toBeUndefined();
    expect(result.providerTaskId).toBeUndefined();
  });

  it('passes Retry-After through to the HTTP layer for 429 responses', async () => {
    const mock = createMockFetch([
      { status: 429, headers: { 'retry-after': '0' }, body: { error: { message: 'slow down' } } },
      TTS_SUCCESS,
    ]);
    const result = await createProvider(mock).process(ttsTask);
    expect(result.output?.audio?.url).toBe('https://cdn.example.com/tts.mp3');
    expect(mock.calls).toHaveLength(2);
  });
});
