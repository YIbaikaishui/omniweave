import { describe, expect, it } from 'vitest';
import {
  ErrorCode,
  ProviderTaskType,
  SensenovaProvider,
  type FetchLike,
  type ProviderTask,
  type SensenovaProviderOptions,
} from '../../src/index';
import { createMockFetch } from '../../src/testing/index';
import { createCredentials, providerOptions } from '../helpers';
import { ERROR_CONTRACT_CASES, hangingFetch } from '../provider-error-cases';

function createProvider(mock: FetchLike | undefined, extra: Partial<SensenovaProviderOptions> = {}) {
  return new SensenovaProvider(
    providerOptions({
      ...(mock ? { fetch: mock } : {}),
      timeoutMs: 20,
      requestTimeoutMs: 20,
      ...extra,
    }),
  );
}

const imageTask: ProviderTask = {
  id: 'sn-img-1',
  type: ProviderTaskType.IMAGE_GENERATION,
  model: 'sensenova-u1-fast',
  input: { prompt: 'A futuristic city at sunrise' },
};

describe('SensenovaProvider: process', () => {
  it('generates images synchronously with the 2752x1536 default and parses URL/size fields', async () => {
    const mock = createMockFetch([
      {
        body: {
          data: [
            { url: 'https://sensenova.example/out-1.png', size: '2752x1536' },
            { url: 'https://sensenova.example/out-2.png', dimensions: '1024x1024' },
            { b64_json: 'data:image/png;base64,AAAA' },
            { noUrl: true },
          ],
        },
      },
    ]);
    const result = await createProvider(mock).process(imageTask, {
      providerModel: 'sensenova-u1-fast',
    });

    expect(result.output?.images).toEqual([
      { url: 'https://sensenova.example/out-1.png', size: '2752x1536' },
      { url: 'https://sensenova.example/out-2.png', size: '1024x1024' },
    ]);
    expect(mock.calls[0]).toMatchObject({
      url: 'https://sensenova.example/images/generations',
      method: 'POST',
      headers: {
        authorization: 'Bearer sensenova-key',
        'content-type': 'application/json',
      },
    });
    expect(JSON.parse(String(mock.calls[0]?.body))).toEqual({
      model: 'sensenova-u1-fast',
      prompt: 'A futuristic city at sunrise',
      n: 1,
      size: '2752x1536',
    });
  });

  it('honours explicit n and size for image-to-image tasks', async () => {
    const mock = createMockFetch([
      { body: { data: [{ url: 'https://sensenova.example/i2i.png' }] } },
    ]);
    const result = await createProvider(mock).process({
      id: 'sn-i2i',
      type: ProviderTaskType.IMAGE_TO_IMAGE,
      model: 'sensenova-u1-fast',
      input: { prompt: 'Make it pop', n: 3, size: '1024x1024' },
    });
    expect(result.output?.images).toEqual([{ url: 'https://sensenova.example/i2i.png' }]);
    expect(JSON.parse(String(mock.calls[0]?.body))).toMatchObject({ n: 3, size: '1024x1024' });
  });

  it('fails cleanly for missing data, empty data and data:image-only responses', async () => {
    for (const body of [
      {},
      { data: [] },
      { data: [{ b64_json: 'data:image/png;base64,AAAA' }] },
    ]) {
      const provider = createProvider(createMockFetch([{ body }]), {
        retry: { maxRetries: 0 },
      });
      const result = await provider.process(imageTask);
      expect(result.output).toBeUndefined();
      expect(result.error).toMatchObject({
        code: ErrorCode.UPSTREAM_RESPONSE_INVALID,
        recoverability: 'terminal',
        providerName: 'sensenova',
      });
      expect(result.error?.message).toContain('HTTP 200');
      expect(result.error?.message).toContain('first 80 bytes=');
    }
  });

  it('returns UNSUPPORTED_TASK and PROVIDER_CREDENTIAL_MISSING', async () => {
    const unsupported = await createProvider(createMockFetch([{ body: {} }])).process({
      id: 'sn-tts',
      type: ProviderTaskType.TEXT_TO_SPEECH,
      model: 'sensenova-u1-fast',
      input: { prompt: 'hello' },
    });
    expect(unsupported.error).toMatchObject({
      code: ErrorCode.UNSUPPORTED_TASK,
      recoverability: 'terminal',
    });

    const noKey = new SensenovaProvider(
      providerOptions({ credentials: createCredentials({ sensenova: { apiKey: '' } }) }),
    );
    const missing = await noKey.process(imageTask);
    expect(missing.error).toMatchObject({
      code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
      recoverability: 'terminal',
    });
  });

  it('forwards AbortSignal to the request', async () => {
    const mock = createMockFetch([{ body: { data: [{ url: 'https://sensenova.example/a.png' }] } }]);
    const controller = new AbortController();
    await createProvider(mock).process(imageTask, { signal: controller.signal });
    expect(mock.calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('SensenovaProvider: no fake async lifecycle', () => {
  it('rejects queryStatus with UNSUPPORTED_OPERATION instead of faking SUCCEEDED', async () => {
    const provider = createProvider(createMockFetch([{ body: {} }]));
    const error = await provider.queryStatus('remote-1', imageTask).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: ErrorCode.UNSUPPORTED_OPERATION,
      recoverability: 'terminal',
      providerName: 'sensenova',
      providerTaskId: 'remote-1',
    });
    await expect(provider.cancel('remote-1')).resolves.toBe(false);
  });
});

describe('SensenovaProvider: error contract (10 classes)', () => {
  it.each(ERROR_CONTRACT_CASES)('$label -> $expectedCode ($expectedRecoverability)', async (testCase) => {
    const fetchImpl = testCase.timeout
      ? hangingFetch
      : createMockFetch([testCase.response ?? { body: {} }]);
    const provider = createProvider(fetchImpl, {
      retry: { maxRetries: testCase.timeout ? 0 : 3, baseDelay: 0, maxDelay: 0, jitter: 0 },
    });
    const result = await provider.process(imageTask, { providerModel: 'sensenova-u1-fast' });
    expect(result.error).toMatchObject({
      code: testCase.expectedCode,
      recoverability: testCase.expectedRecoverability,
      providerName: 'sensenova',
    });
    expect(result.output).toBeUndefined();
    expect(result.providerTaskId).toBeUndefined();
  });
});
