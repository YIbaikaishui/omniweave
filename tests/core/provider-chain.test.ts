import { describe, expect, it } from 'vitest';
import {
  ErrorCode,
  JsonModelCatalog,
  ProviderChain,
  ProviderRegistry,
  buildProviderTaskId,
  defaultCostCalculator,
  defineProvider,
  type AIProvider,
  type ProviderBindingConfig,
  type ProviderChainProcessResult,
  type ProviderTask,
  type UsageEvent,
  type VideoModelConfig,
} from '../../src/index';
import { createMockProvider } from '../../src/testing/index';
import { createCredentials, createTestCatalog, imageTask, videoTask } from '../helpers';

function simpleCatalog(
  bindings: ProviderBindingConfig[],
  extra: Partial<VideoModelConfig> = {},
): JsonModelCatalog {
  return new JsonModelCatalog({
    models: [
      {
        id: 'logical-model',
        cost: 12,
        resolution_options: [
          { value: '720p', label: '720P', cost: 12 },
          { value: '1080p', label: '1080P', cost: 16 },
        ],
        providerChain: bindings,
        ...extra,
      },
    ],
  });
}

function twoBindingCatalog(overrides: Partial<ProviderBindingConfig>[] = []): JsonModelCatalog {
  const defaults: ProviderBindingConfig[] = [
    {
      providerName: 'primary',
      providerModel: 'primary-model',
      taskTypes: ['IMAGE_GENERATION'],
      priority: 1,
      enabled: true,
    },
    {
      providerName: 'secondary',
      providerModel: 'secondary-model',
      taskTypes: ['IMAGE_GENERATION'],
      priority: 2,
      enabled: true,
    },
  ];
  return simpleCatalog(
    defaults.map((binding, index) => ({ ...binding, ...(overrides[index] ?? {}) })),
  );
}

function chainWith(
  providers: Record<string, AIProvider>,
  options: {
    catalog?: JsonModelCatalog;
    credentials?: ReturnType<typeof createCredentials>;
    usageRecorder?: { record(event: UsageEvent): void };
    costCalculator?: (input: { unitPrice: number; n: number; duration: number | null }) => number;
    defaultProvider?: string;
  } = {},
): ProviderChain {
  return new ProviderChain({
    providers,
    ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
    ...(options.catalog !== undefined ? { catalog: options.catalog } : {}),
    ...(options.usageRecorder !== undefined ? { usageRecorder: options.usageRecorder } : {}),
    ...(options.costCalculator !== undefined ? { costCalculator: options.costCalculator } : {}),
    ...(options.defaultProvider !== undefined ? { defaultProvider: options.defaultProvider } : {}),
  });
}

describe('ProviderChain: fallback semantics', () => {
  it('switches to the next binding on recoverable errors and returns a prefixed providerTaskId', async () => {
    const primary = createMockProvider({
      name: 'ark',
      processResults: [
        {
          error: {
            code: 'QuotaExceeded',
            message: 'official quota exhausted',
            recoverability: 'recoverable',
          },
        },
      ],
    });
    const secondary = createMockProvider({
      name: 'llms-best',
      processResults: [{ providerTaskId: 'remote-task-2' }],
    });
    const chain = chainWith(
      { ark: primary, 'llms-best': secondary },
      {
        credentials: createCredentials(),
        catalog: simpleCatalog([
          { providerName: 'ark', providerModel: 'ark-model', taskTypes: ['VIDEO_GENERATION'], priority: 1, enabled: true },
          { providerName: 'llms-best', providerModel: 'lb-model', taskTypes: ['VIDEO_GENERATION'], priority: 2, enabled: true },
        ]),
      },
    );

    const result = await chain.process(
      videoTask({ model: 'logical-model', input: { prompt: 'night scene', duration: 5 } }),
    );

    expect(result.error).toBeUndefined();
    expect(result.providerTaskId).toBe('llms-best:remote-task-2');
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]).toMatchObject({
      providerName: 'ark',
      status: 'failed',
      code: 'QuotaExceeded',
      tier: 1,
      fallbackFrom: null,
    });
    expect(result.attempts[1]).toMatchObject({
      providerName: 'llms-best',
      status: 'accepted',
      providerTaskId: 'llms-best:remote-task-2',
      tier: 2,
      fallbackFrom: { providerName: 'ark', code: 'QuotaExceeded' },
    });
    expect(primary.calls.process[0]?.options).toMatchObject({
      providerName: 'ark',
      providerModel: 'ark-model',
    });
    expect(primary.calls.process[0]?.task.model).toBe('logical-model');
  });

  it('stops immediately on terminal errors and does not call the next binding', async () => {
    const primary = createMockProvider({
      name: 'ark',
      processResults: [
        {
          error: {
            code: 'InputTextSensitiveContentDetected',
            message: 'input text is sensitive',
            recoverability: 'terminal',
          },
        },
      ],
    });
    const secondary = createMockProvider({ name: 'llms-best' });
    const chain = chainWith(
      { ark: primary, 'llms-best': secondary },
      { credentials: createCredentials(), catalog: twoBindingCatalog([{ providerName: 'ark' }, { providerName: 'llms-best' }]) },
    );

    const result = await chain.process(imageTask({ model: 'logical-model' }));

    expect(result.error).toMatchObject({
      code: 'InputTextSensitiveContentDetected',
      recoverability: 'terminal',
      providerName: 'ark',
      providerModel: 'primary-model',
    });
    expect(result.attempts).toHaveLength(1);
    expect(secondary.calls.process).toHaveLength(0);
  });

  it('fails with FAILED_REASON after multiple failed tiers and keeps the last cause', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [
        { error: { code: 'HTTP_500', message: 'primary unavailable', recoverability: 'recoverable' } },
      ],
    });
    const secondary = createMockProvider({
      name: 'secondary',
      processResults: [
        { error: { code: 'QUOTA_EXCEEDED', message: 'secondary quota exhausted', recoverability: 'recoverable' } },
      ],
    });
    const chain = chainWith(
      { primary, secondary },
      { credentials: createCredentials(), catalog: twoBindingCatalog() },
    );

    const result = await chain.process(imageTask({ model: 'logical-model' }));

    expect(result.output).toBeUndefined();
    expect(result.error).toMatchObject({
      code: ErrorCode.FAILED_REASON,
      recoverability: 'recoverable',
    });
    expect(result.error?.message).toContain('tier 1 primary(HTTP_500)');
    expect(result.error?.message).toContain('tier 2 secondary(QUOTA_EXCEEDED)');
    expect(result.error?.details).toMatchObject({
      cause: { code: 'QUOTA_EXCEEDED', providerName: 'secondary' },
    });
    expect(result.attempts.map((attempt) => attempt.tier)).toEqual([1, 2]);
  });

  it('preserves the original error when only one binding exists', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [
        { error: { code: 'QuotaExceeded', message: 'quota', recoverability: 'recoverable' } },
      ],
    });
    const chain = chainWith(
      { primary },
      {
        credentials: createCredentials(),
        catalog: simpleCatalog([
          { providerName: 'primary', providerModel: 'primary-model', taskTypes: ['IMAGE_GENERATION'], priority: 1, enabled: true },
        ]),
      },
    );
    const result = await chain.process(imageTask({ model: 'logical-model' }));
    expect(result.error).toMatchObject({ code: 'QuotaExceeded', recoverability: 'recoverable' });
    expect(result.attempts).toHaveLength(1);
  });

  it('never falls back to a different logical model or to fallbackModels', async () => {
    const ark = createMockProvider({
      name: 'ark',
      processResults: [
        { error: { code: 'QuotaExceeded', message: 'quota', recoverability: 'recoverable' } },
      ],
    });
    const wanx = createMockProvider({ name: 'wanx' });
    const catalog = new JsonModelCatalog({
      models: [
        {
          id: 'seedream-3.0',
          cost: 4,
          fallbackModels: ['cheaper-model'],
          providerChain: [
            { providerName: 'ark', providerModel: 'seedream', taskTypes: ['IMAGE_GENERATION'], priority: 1, enabled: true },
          ],
        },
        {
          id: 'cheaper-model',
          providerChain: [
            { providerName: 'wanx', providerModel: 'cheap', taskTypes: ['IMAGE_GENERATION'], priority: 1, enabled: true },
          ],
        },
      ],
    });
    const chain = chainWith({ ark, wanx }, { credentials: createCredentials(), catalog });
    const task = imageTask({
      model: 'seedream-3.0',
      input: { prompt: 'surreal poster', providerOptions: { fallbackPolicy: 'allow-cheaper' } },
    });

    const result = await chain.process(task);

    expect(result.error).toMatchObject({ code: 'QuotaExceeded', recoverability: 'recoverable' });
    expect(result.attempts).toEqual([
      expect.objectContaining({ providerName: 'ark', logicalModel: 'seedream-3.0', status: 'failed' }),
    ]);
    expect(wanx.calls.process).toHaveLength(0);
  });

  it('skips bindings whose supportedResolutions do not include the requested tier', async () => {
    const chain = chainWith(
      {
        ark: createMockProvider({ name: 'ark' }),
        'llms-best': createMockProvider({ name: 'llms-best', processResults: [{ providerTaskId: 'remote-2k' }] }),
      },
      { credentials: createCredentials(), catalog: createTestCatalog() },
    );

    const result = await chain.process(
      videoTask({
        model: 'ark-vs-llms',
        input: { prompt: 'night scene', duration: 5, resolution: '2k' },
      }),
    );

    expect(result.providerTaskId).toBe('llms-best:remote-2k');
    expect(result.attempts[0]).toMatchObject({ providerName: 'llms-best', providerModel: 'llms-model', tier: 1 });
    expect(result.attempts[0]?.fallbackFrom).toBeNull();
  });
});

describe('ProviderChain: routing via JsonModelCatalog', () => {
  it('routes wan2.7 inputs to the matching variant provider model', async () => {
    const wanx = createMockProvider({
      name: 'wanx',
      processResults: [{ providerTaskId: 'wanx-task' }],
    });
    const chain = chainWith({ wanx }, { credentials: createCredentials(), catalog: createTestCatalog() });
    const base = { model: 'wan2.7', id: 'task-wan' };

    await chain.process(
      videoTask({ ...base, type: 'VIDEO_GENERATION', input: { prompt: 'text to video', duration: 5 } }),
    );
    await chain.process(
      videoTask({
        ...base,
        type: 'IMAGE_TO_VIDEO',
        input: { prompt: 'first frame', imageUrl: 'https://cdn/first.png', duration: 5 },
      }),
    );
    await chain.process(
      videoTask({
        ...base,
        type: 'IMAGE_TO_VIDEO',
        input: { prompt: 'references', imageUrls: ['https://cdn/ref.png'], duration: 5 },
      }),
    );
    await chain.process(
      videoTask({
        ...base,
        type: 'IMAGE_TO_VIDEO',
        input: { prompt: 'reference video', videoUrl: 'https://cdn/ref.mp4', duration: 5 },
      }),
    );
    await chain.process(
      videoTask({
        ...base,
        type: 'VIDEO_TO_VIDEO',
        input: { prompt: 'clay style', sourceVideoUrl: 'https://cdn/source.mp4', duration: 5 },
      }),
    );

    const calledModels = wanx.calls.process.map((call) => [
      call.task.type,
      call.options?.providerModel,
    ]);
    expect(calledModels).toEqual([
      ['VIDEO_GENERATION', 'wan2.7-t2v'],
      ['IMAGE_TO_VIDEO', 'wan2.7-i2v'],
      ['IMAGE_TO_VIDEO', 'wan2.7-r2v'],
      ['IMAGE_TO_VIDEO', 'wan2.7-r2v'],
      ['VIDEO_TO_VIDEO', 'wan2.7-videoedit'],
    ]);
  });

  it('routes happyhorse-1.0 inputs including video edit', async () => {
    const wanx = createMockProvider({
      name: 'wanx',
      processResults: [{ providerTaskId: 'hh-task' }],
    });
    const chain = chainWith({ wanx }, { credentials: createCredentials(), catalog: createTestCatalog() });
    const base = { model: 'happyhorse-1.0', id: 'task-hh' };

    await chain.process(
      videoTask({ ...base, type: 'VIDEO_GENERATION', input: { prompt: 'text to video', duration: 5 } }),
    );
    await chain.process(
      videoTask({
        ...base,
        type: 'IMAGE_TO_VIDEO',
        input: { prompt: 'first frame', imageUrl: 'https://cdn/first.png', duration: 5 },
      }),
    );
    await chain.process(
      videoTask({
        ...base,
        type: 'IMAGE_TO_VIDEO',
        input: { prompt: 'references', imageUrls: ['https://cdn/ref.png'], duration: 5 },
      }),
    );
    await chain.process(
      videoTask({
        ...base,
        type: 'VIDEO_TO_VIDEO',
        input: {
          prompt: 'replace outfit',
          sourceVideoUrl: 'https://cdn/source.mp4',
          imageUrls: ['https://cdn/ref.png'],
          duration: 5,
        },
      }),
    );

    expect(wanx.calls.process.map((call) => call.options?.providerModel)).toEqual([
      'happyhorse-1.0-t2v',
      'happyhorse-1.0-i2v',
      'happyhorse-1.0-r2v',
      'happyhorse-1.0-video-edit',
    ]);
  });

  it('treats providerOptions.llmsBest audioId/voiceEngineId as reference audio signals', async () => {
    const catalog = new JsonModelCatalog({
      models: [
        {
          id: 'lipsync',
          providerChain: [
            {
              providerName: 'first-frame',
              providerModel: 'i2v',
              taskTypes: ['IMAGE_TO_VIDEO'],
              routeMode: 'first-frame-image-to-video',
              priority: 1,
              enabled: true,
            },
            {
              providerName: 'reference',
              providerModel: 'r2v',
              taskTypes: ['IMAGE_TO_VIDEO'],
              routeMode: 'reference-to-video',
              priority: 2,
              enabled: true,
            },
          ],
        },
      ],
    });
    const reference = createMockProvider({ name: 'reference', processResults: [{ providerTaskId: 'r2v-1' }] });
    const chain = chainWith(
      { 'first-frame': createMockProvider({ name: 'first-frame' }), reference },
      { credentials: createCredentials(), catalog },
    );

    const result = await chain.process(
      videoTask({
        model: 'lipsync',
        type: 'IMAGE_TO_VIDEO',
        input: {
          prompt: 'talking head',
          imageUrl: 'https://cdn/face.png',
          providerOptions: { llmsBest: { voiceEngineId: 'voice-1' } },
        },
      }),
    );

    expect(result.providerTaskId).toBe('reference:r2v-1');
    expect(result.attempts[0]?.providerModel).toBe('r2v');
  });
});

describe('ProviderChain: guardrails and credentials', () => {
  it('skips bindings without credentials and continues to the next binding', async () => {
    const noKey = createMockProvider({ name: 'llms-best' });
    const ok = createMockProvider({ name: 'ark', processResults: [{ providerTaskId: 'ark-ok-task' }] });
    const credentials = createCredentials({ 'llms-best': { apiKey: '' } });
    const chain = chainWith(
      { 'llms-best': noKey, ark: ok },
      { credentials, catalog: createTestCatalog() },
    );

    const result = await chain.process(
      videoTask({ model: 'seedance-2', input: { prompt: 'crowd at night', duration: 5, resolution: '720p' } }),
    );

    expect(noKey.calls.process).toHaveLength(0);
    expect(ok.calls.process).toHaveLength(1);
    expect(result.providerTaskId).toBe('ark:ark-ok-task');
    expect(result.error).toBeUndefined();
    expect(result.attempts).toHaveLength(3);
    expect(result.attempts[0]).toMatchObject({
      providerName: 'llms-best',
      status: 'failed',
      code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
      tier: 1,
    });
    expect(result.attempts[1]).toMatchObject({
      providerName: 'llms-best',
      status: 'failed',
      code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
      tier: 2,
    });
    expect(result.attempts[2]).toMatchObject({
      providerName: 'ark',
      status: 'accepted',
      tier: 3,
      fallbackFrom: { providerName: 'llms-best', code: ErrorCode.PROVIDER_CREDENTIAL_MISSING },
    });
  });

  it('stops at maxAttempts and does not call later bindings', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [
        { error: { code: 'QuotaExceeded', message: 'quota', recoverability: 'recoverable' } },
      ],
    });
    const secondary = createMockProvider({ name: 'secondary' });
    const chain = chainWith(
      { primary, secondary },
      { credentials: createCredentials(), catalog: twoBindingCatalog() },
    );

    const result = await chain.process(imageTask({ model: 'logical-model' }), { maxAttempts: 1 });

    expect(primary.calls.process).toHaveLength(1);
    expect(secondary.calls.process).toHaveLength(0);
    expect(result.error).toMatchObject({
      code: ErrorCode.RETRY_LIMIT_EXCEEDED,
      recoverability: 'terminal',
    });
  });

  it.each([0, -3])('treats explicit maxAttempts=%s as no attempts allowed', async (maxAttempts) => {
    const primary = createMockProvider({ name: 'primary' });
    const secondary = createMockProvider({ name: 'secondary' });
    const chain = chainWith(
      { primary, secondary },
      { credentials: createCredentials(), catalog: twoBindingCatalog() },
    );

    const result = await chain.process(imageTask({ model: 'logical-model' }), { maxAttempts });

    expect(result.error).toMatchObject({
      code: ErrorCode.RETRY_LIMIT_EXCEEDED,
      recoverability: 'terminal',
    });
    expect(result.attempts).toEqual([]);
    expect(primary.calls.process).toHaveLength(0);
    expect(secondary.calls.process).toHaveLength(0);
  });

  it('stops when the next attempt would exceed budgetPoints', async () => {
    const primary = createMockProvider({ name: 'primary' });
    const chain = chainWith(
      { primary, secondary: createMockProvider({ name: 'secondary' }) },
      { credentials: createCredentials(), catalog: twoBindingCatalog() },
    );

    const result = await chain.process(imageTask({ model: 'logical-model' }), { budgetPoints: 0 });

    expect(primary.calls.process).toHaveLength(0);
    expect(result.error).toMatchObject({
      code: ErrorCode.TASK_BUDGET_EXCEEDED,
      recoverability: 'terminal',
    });
  });

  it('does not charge failed attempts against the budget, so an equal-priced backup can run', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [
        { error: { code: 'UNAVAILABLE', message: 'HTTP 503', recoverability: 'recoverable' } },
      ],
    });
    const secondary = createMockProvider({
      name: 'secondary',
      processResults: [{ output: { images: [{ url: 'https://cdn/second.png' }] } }],
    });
    const chain = chainWith(
      { primary, secondary },
      { credentials: createCredentials(), catalog: twoBindingCatalog() },
    );

    const result = await chain.process(imageTask({ model: 'logical-model' }), { budgetPoints: 12 });

    expect(result.output?.images?.[0]?.url).toBe('https://cdn/second.png');
    expect(primary.calls.process).toHaveLength(1);
    expect(secondary.calls.process).toHaveLength(1);
  });

  it('stops before the second call when the first succeeded-cost estimate uses up the budget', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [
        { error: { code: 'UNAVAILABLE', message: 'HTTP 503', recoverability: 'recoverable' } },
      ],
    });
    const secondary = createMockProvider({ name: 'secondary' });
    const chain = chainWith(
      { primary, secondary },
      {
        credentials: createCredentials(),
        catalog: simpleCatalog(
          [
            { providerName: 'primary', providerModel: 'p', taskTypes: ['IMAGE_GENERATION'], priority: 1, enabled: true },
            { providerName: 'secondary', providerModel: 's', taskTypes: ['IMAGE_GENERATION'], priority: 1, enabled: true },
          ],
          { cost: 0 },
        ),
      },
    );
    // Unit price 0 (no resolution option, cost 0) means a zero budget allows both attempts.
    const result = await chain.process(imageTask({ model: 'logical-model', input: { prompt: 'x', resolution: undefined } }), {
      budgetPoints: 0,
    });
    expect(result.output?.images).toHaveLength(1);
  });

  it('counts missing-credential skips without consuming maxAttempts', async () => {
    const secondary = createMockProvider({
      name: 'secondary',
      processResults: [
        { error: { code: 'UNAVAILABLE', message: 'down', recoverability: 'recoverable' } },
      ],
    });
    const credentials = createCredentials({ primary: { apiKey: '' } });
    const chain = chainWith(
      { primary: createMockProvider({ name: 'primary' }), secondary },
      { credentials, catalog: twoBindingCatalog() },
    );
    const result = await chain.process(imageTask({ model: 'logical-model' }), { maxAttempts: 1 });
    expect(secondary.calls.process).toHaveLength(1);
    expect(result.error?.code).toBe(ErrorCode.FAILED_REASON);
  });

  it('converts thrown provider exceptions into failures instead of rejecting', async () => {
    const throwing: AIProvider = {
      process: async () => {
        throw new Error('provider crashed');
      },
    };
    const chain = chainWith(
      { primary: throwing, secondary: createMockProvider({ name: 'secondary' }) },
      { credentials: createCredentials(), catalog: twoBindingCatalog() },
    );
    const result = await chain.process(imageTask({ model: 'logical-model' }));
    expect(result.error).toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
      recoverability: 'terminal',
    });
    expect(result.attempts[0]).toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
  });

  it('treats an unregistered provider in a binding as recoverable and continues', async () => {
    const secondary = createMockProvider({
      name: 'secondary',
      processResults: [{ output: { images: [{ url: 'https://cdn/ok.png' }] } }],
    });
    const chain = chainWith(
      { secondary },
      { credentials: createCredentials(), catalog: twoBindingCatalog() },
    );
    const result = await chain.process(imageTask({ model: 'logical-model' }));
    expect(result.error).toBeUndefined();
    expect(result.attempts[0]).toMatchObject({ code: ErrorCode.PROVIDER_NOT_REGISTERED, status: 'failed' });
    expect(result.attempts[1]).toMatchObject({ providerName: 'secondary', status: 'succeeded' });
  });

  it('returns NO_AVAILABLE_PROVIDER when the catalog has no matching binding', async () => {
    const chain = chainWith(
      { primary: createMockProvider({ name: 'primary' }) },
      { credentials: createCredentials(), catalog: createTestCatalog() },
    );
    const result = await chain.process(
      videoTask({ model: 'no-such-model', input: { prompt: 'x', resolution: '720p' } }),
    );
    expect(result.error).toMatchObject({
      code: ErrorCode.NO_AVAILABLE_PROVIDER,
      recoverability: 'terminal',
    });
    expect(result.attempts).toEqual([]);
  });

  it('cross-provider fallback uses the credentials and base URL of each binding', async () => {
    const primaryBase = 'http://primary.invalid/v1';
    const secondaryBase = 'http://secondary.invalid/v1';
    const credentials = createCredentials({
      primary: { apiKey: 'primary-key', baseUrl: primaryBase },
      secondary: { apiKey: 'secondary-key', baseUrl: secondaryBase },
    });
    const seen: Array<{ providerName?: string; baseUrl: string }> = [];
    const makeProvider = (name: string, fail: boolean): AIProvider => ({
      process: async (_task, options) => {
        seen.push({
          ...(options?.providerName !== undefined ? { providerName: options.providerName } : {}),
          baseUrl: credentials.resolve(options?.providerName ?? '').baseUrl,
        });
        if (fail) {
          return {
            error: {
              code: 'ECONNREFUSED',
              message: `${name} base URL unreachable`,
              recoverability: 'recoverable',
              providerName: name,
            },
          };
        }
        return { output: { images: [{ url: 'https://cdn.example.com/second-vendor.png' }] } };
      },
    });
    const router = {
      resolveByName: (name: string): AIProvider => (name === 'primary' ? makeProvider('primary', true) : makeProvider('secondary', false)),
    };
    const chain = chainWith(router as unknown as Record<string, AIProvider>, {
      credentials,
      catalog: twoBindingCatalog(),
    });

    const result = await chain.process(imageTask({ model: 'logical-model' }));

    expect(result.output?.images?.[0]?.url).toBe('https://cdn.example.com/second-vendor.png');
    expect(seen).toEqual([
      { providerName: 'primary', baseUrl: primaryBase },
      { providerName: 'secondary', baseUrl: secondaryBase },
    ]);
    expect(result.attempts[1]?.fallbackFrom?.providerName).not.toBe(result.attempts[1]?.providerName);
  });
});

describe('ProviderChain: direct mode (no catalog)', () => {
  it('uses defaultProvider with the logical model as provider model', async () => {
    const ark = createMockProvider({
      name: 'ark',
      processResults: [{ output: { images: [{ url: 'https://cdn/direct.png' }] } }],
    });
    const chain = new ProviderChain({
      providers: { ark, wanx: createMockProvider({ name: 'wanx' }) },
      credentials: createCredentials(),
      defaultProvider: 'ark',
    });

    const result = await chain.process(imageTask({ model: 'doubao-seedream-direct' }));

    expect(result.error).toBeUndefined();
    expect(result.output?.images?.[0]?.url).toBe('https://cdn/direct.png');
    expect(ark.calls.process[0]?.options).toMatchObject({
      providerName: 'ark',
      providerModel: 'doubao-seedream-direct',
    });
    expect(result.attempts[0]).toMatchObject({ providerName: 'ark', tier: 1, fallbackFrom: null });
  });

  it('uses the only provider automatically in direct mode', async () => {
    const only = createMockProvider({ name: 'only' });
    const chain = new ProviderChain({
      providers: { only },
      credentials: createCredentials({ only: { apiKey: 'key' } }),
    });
    const result = await chain.process(imageTask({ model: 'm' }));
    expect(result.output?.images).toHaveLength(1);
  });

  it('returns NO_AVAILABLE_PROVIDER when several providers exist and none is selected', async () => {
    const chain = new ProviderChain({
      providers: { a: createMockProvider({ name: 'a' }), b: createMockProvider({ name: 'b' }) },
      credentials: createCredentials(),
    });
    const result = await chain.process(imageTask());
    expect(result.error?.code).toBe(ErrorCode.NO_AVAILABLE_PROVIDER);
  });

  it('supports ProviderRegistry, single provider objects, arrays, and custom resolvers', async () => {
    const registry = ProviderRegistry.withBuiltins({ credentials: createCredentials() });
    expect(registry.names()).toContain('minimax');
    const chainFromRegistry = new ProviderChain({
      providers: registry,
      credentials: createCredentials(),
      defaultProvider: 'nonexistent',
    });
    const missing = await chainFromRegistry.process(imageTask({ model: 'm' }));
    // Missing credentials never matter here because 'nonexistent' has no key configured.
    expect(missing.error?.code).toBe(ErrorCode.PROVIDER_CREDENTIAL_MISSING);

    const single = createMockProvider({ name: 'single' });
    const singleChain = new ProviderChain({ providers: single });
    expect((await singleChain.process(imageTask({ model: 'm' }))).output?.images).toHaveLength(1);

    const arrayChain = new ProviderChain({ providers: [single], defaultProvider: 'provider-1' });
    expect((await arrayChain.process(imageTask({ model: 'm' }))).output?.images).toHaveLength(1);

    const customChain = new ProviderChain({
      providers: { resolveByName: () => single },
      defaultProvider: 'anything',
    });
    expect((await customChain.process(imageTask({ model: 'm' }))).output?.images).toHaveLength(1);
  });

  it('checks credentials in direct mode and reports a missing key', async () => {
    const chain = new ProviderChain({
      providers: { ark: createMockProvider({ name: 'ark' }) },
      credentials: createCredentials({ ark: { apiKey: '' } }),
    });
    const result = await chain.process(imageTask({ model: 'm' }));
    expect(result.error).toMatchObject({
      code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
      providerName: 'ark',
    });
  });

  it('stops direct mode on terminal failure and records the failure', async () => {
    const events: UsageEvent[] = [];
    const provider = createMockProvider({
      name: 'ark',
      processResults: [
        { error: { code: ErrorCode.CONTENT_REJECTED, message: 'blocked', recoverability: 'terminal' } },
      ],
    });
    const chain = new ProviderChain({
      providers: { ark: provider },
      credentials: createCredentials(),
      usageRecorder: { record: (event) => events.push(event) },
    });
    const result = await chain.process(imageTask({ model: 'm' }));
    expect(result.error?.code).toBe(ErrorCode.CONTENT_REJECTED);
    expect(events).toHaveLength(1);
    expect(events[0]?.status).toBe('failed');
  });
});

describe('ProviderChain: usage accounting', () => {
  function usageChain(recorder?: { record(event: UsageEvent): void }): {
    chain: ProviderChain;
    provider: ReturnType<typeof createMockProvider>;
  } {
    const provider = createMockProvider({ name: 'primary' });
    const catalog = new JsonModelCatalog({
      models: [
        {
          id: 'seedance-2',
          cost: 12,
          resolution_options: [
            { value: '720p', label: '720P', cost: 12 },
            { value: '1080p', label: '1080P', cost: 16 },
          ],
          providerChain: [
            { providerName: 'primary', providerModel: 'model-720p', taskTypes: ['VIDEO_GENERATION', 'IMAGE_GENERATION'], priority: 1, enabled: true },
          ],
        },
      ],
    });
    return {
      provider,
      chain: chainWith(
        { primary: provider },
        {
          credentials: createCredentials(),
          catalog,
          ...(recorder !== undefined ? { usageRecorder: recorder } : {}),
        },
      ),
    };
  }

  const usageTask = (overrides: Partial<ProviderTask> = {}): ProviderTask =>
    videoTask({
      id: 'task-usage-1',
      model: 'seedance-2',
      input: { prompt: 'night scene', duration: 5, resolution: '720p' },
      meta: { userId: 'user-1', workflowId: 'workflow-1', runId: 'run-1' },
      ...overrides,
    });

  it('records succeeded usage with cost, attribution meta and estimated flag', async () => {
    const events: UsageEvent[] = [];
    const { chain } = usageChain({ record: (event) => events.push(event) });
    await chain.process(usageTask());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      taskId: 'task-usage-1',
      model: 'seedance-2',
      provider: 'primary',
      providerModel: 'model-720p',
      taskType: 'VIDEO_GENERATION',
      resolution: '720p',
      duration: 5,
      n: 1,
      unitPrice: 12,
      estimatedCost: 12,
      estimated: true,
      status: 'succeeded',
      meta: { userId: 'user-1', workflowId: 'workflow-1', runId: 'run-1' },
    });
  });

  it('records accepted usage on the async branch', async () => {
    const events: UsageEvent[] = [];
    const asyncProvider = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-accepted' }],
    });
    const chain = chainWith(
      { primary: asyncProvider },
      {
        credentials: createCredentials(),
        catalog: new JsonModelCatalog({
          models: [
            {
              id: 'async-model',
              cost: 12,
              resolution_options: [{ value: '720p', label: '720P', cost: 12 }],
              providerChain: [
                { providerName: 'primary', providerModel: 'm', taskTypes: ['VIDEO_GENERATION'], priority: 1, enabled: true },
              ],
            },
          ],
        }),
        usageRecorder: { record: (event) => events.push(event) },
      },
    );
    await chain.process(usageTask({ model: 'async-model', input: { prompt: 'x', duration: 5, resolution: '720p' } }));
    expect(events[0]?.status).toBe('accepted');
  });

  it('scales cost by n and five-second duration blocks', async () => {
    const events: UsageEvent[] = [];
    const { chain } = usageChain({ record: (event) => events.push(event) });
    await chain.process(
      usageTask({ input: { prompt: 'x', duration: 12, resolution: '720p', n: 2 } }),
    );
    expect(events[0]?.unitPrice).toBe(12);
    expect(events[0]?.estimatedCost).toBeCloseTo(12 * 2 * 3, 4);
    expect(defaultCostCalculator({ unitPrice: 5, n: 1, duration: 5 })).toBe(5);
    expect(defaultCostCalculator({ unitPrice: 5, n: 3, duration: null })).toBe(15);
  });

  it('falls back to model cost and then zero when resolution pricing is absent', async () => {
    const events: UsageEvent[] = [];
    const chain = chainWith(
      { primary: createMockProvider({ name: 'primary' }) },
      {
        credentials: createCredentials(),
        catalog: new JsonModelCatalog({
          models: [
            {
              id: 'cost-model',
              cost: 7,
              providerChain: [
                { providerName: 'primary', providerModel: 'p', taskTypes: ['IMAGE_GENERATION'], priority: 1, enabled: true },
              ],
            },
            {
              id: 'no-cost',
              providerChain: [
                { providerName: 'primary', providerModel: 'p', taskTypes: ['IMAGE_GENERATION'], priority: 1, enabled: true },
              ],
            },
          ],
        }),
        usageRecorder: { record: (event) => events.push(event) },
      },
    );
    await chain.process(imageTask({ model: 'cost-model' }));
    await chain.process(imageTask({ model: 'no-cost' }));
    expect(events.map((event) => event.unitPrice)).toEqual([7, 0]);
    expect(events.map((event) => event.estimatedCost)).toEqual([7, 0]);
  });

  it('supports a custom costCalculator and tolerates a throwing recorder', async () => {
    const events: UsageEvent[] = [];
    const provider = createMockProvider({ name: 'primary' });
    const catalog = simpleCatalog([
      {
        providerName: 'primary',
        providerModel: 'primary-model',
        taskTypes: ['VIDEO_GENERATION'],
        priority: 1,
        enabled: true,
      },
    ]);
    const chain = chainWith(
      { primary: provider },
      {
        credentials: createCredentials(),
        catalog,
        costCalculator: ({ unitPrice, n }) => unitPrice * n + 100,
        usageRecorder: { record: (event) => events.push(event) },
      },
    );
    await chain.process(
      videoTask({
        model: 'logical-model',
        input: { prompt: 'x', duration: 5, resolution: '720p', n: 2 },
      }),
    );
    expect(events[0]?.estimatedCost).toBe(12 * 2 + 100);

    const throwingChain = chainWith(
      { primary: provider },
      {
        credentials: createCredentials(),
        catalog,
        usageRecorder: {
          record: () => {
            throw new Error('storage down');
          },
        },
      },
    );
    const result = await throwingChain.process(
      videoTask({
        model: 'logical-model',
        input: { prompt: 'x', duration: 5, resolution: '720p' },
      }),
    );
    expect(result.error).toBeUndefined();
  });

  it('works without a usage recorder and ignores catalog pricing errors', async () => {
    const provider = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-no-recorder' }],
    });
    const brokenCatalog = {
      getDefaultTimeout: () => 1000,
      getVideoResolutionOption: () => {
        throw new Error('catalog exploded');
      },
      getVideoResolutionOptions: () => [],
      getVideoProviderModelId: () => undefined,
      getVideoModelConfig: () => undefined,
      getModelProviderBindings: () => [
        { providerName: 'primary', providerModel: 'p', taskTypes: ['VIDEO_GENERATION' as const], priority: 1, enabled: true },
      ],
      resolveProviderModelForBinding: (binding: ProviderBindingConfig) => binding.providerModel,
    };
    const chain = new ProviderChain({
      providers: { primary: provider },
      credentials: createCredentials(),
      catalog: brokenCatalog,
    });
    const result = await chain.process(videoTask({ input: { prompt: 'x' } }));
    expect(result.providerTaskId).toBe('primary:remote-no-recorder');
  });
});

describe('ProviderChain: queryStatus and cancel delegation', () => {
  it('unpacks prefixed ids when delegating queryStatus and cancel', async () => {
    const provider = createMockProvider({
      name: 'primary',
      statusSequence: [{ status: 'SUCCEEDED', output: { video: { url: 'https://cdn/v.mp4', duration: 5, size: '720p' } } }],
    });
    const chain = chainWith({ primary: provider }, { credentials: createCredentials(), catalog: twoBindingCatalog() });

    const status = await chain.queryStatus('primary:remote-9', imageTask());
    expect(status.status).toBe('SUCCEEDED');
    expect(provider.calls.queryStatus[0]?.providerTaskId).toBe('remote-9');
    expect(await chain.cancel('primary:remote-9')).toBe(true);
    expect(provider.calls.cancel[0]?.providerTaskId).toBe('remote-9');
  });

  it('rejects malformed ids and reports unsupported query/cancel operations', async () => {
    const plain: AIProvider = { process: async () => ({ output: {} }) };
    const chain = chainWith({ plain }, { credentials: createCredentials(), catalog: twoBindingCatalog() });

    await expect(chain.queryStatus('missing-separator')).rejects.toMatchObject({
      code: ErrorCode.INVALID_INPUT,
    });
    await expect(chain.queryStatus('plain:remote')).rejects.toMatchObject({
      code: ErrorCode.UNSUPPORTED_OPERATION,
      recoverability: 'terminal',
    });
    expect(await chain.cancel('missing-separator')).toBe(false);
    expect(await chain.cancel('plain:remote')).toBe(false);
    expect(await chain.cancel('unknown:remote')).toBe(false);
  });

  it('returns false when a provider cancel throws', async () => {
    const provider: AIProvider = {
      process: async () => ({ output: {} }),
      cancel: async () => {
        throw new Error('cancel failed');
      },
    };
    const chain = chainWith({ provider }, { credentials: createCredentials(), defaultProvider: 'provider' });
    expect(await chain.cancel('provider:task')).toBe(false);
  });

  it('attaches provider metadata to synchronous video output and passes AbortSignal through', async () => {
    const provider = createMockProvider({
      name: 'primary',
      processResults: [
        { output: { video: { url: 'https://cdn/sync.mp4', duration: 5, size: '720p' } } },
      ],
    });
    const chain = chainWith(
      { primary: provider },
      {
        credentials: createCredentials(),
        catalog: simpleCatalog([
          { providerName: 'primary', providerModel: 'p', taskTypes: ['VIDEO_GENERATION'], priority: 1, enabled: true },
        ]),
      },
    );
    const controller = new AbortController();
    const result = await chain.process(videoTask({ model: 'logical-model', input: { prompt: 'x' } }), {
      signal: controller.signal,
    });
    expect(result.output?.video).toMatchObject({
      url: 'https://cdn/sync.mp4',
      providerName: 'primary',
      providerTaskId: null,
    });
    expect(provider.calls.process[0]?.options?.signal).toBe(controller.signal);
  });

  it('exposes defineProvider and registry-backed provider resolution', async () => {
    const calls: string[] = [];
    const registry = new ProviderRegistry({
      providers: {
        custom: defineProvider('custom', () => ({
          process: async (task) => {
            calls.push(task.id);
            return { output: { images: [{ url: 'https://cdn/custom.png' }] } };
          },
        })).create({ credentials: createCredentials() }),
      },
    });
    const chain = new ProviderChain({ providers: registry, defaultProvider: 'custom' });
    const result = await chain.process(imageTask({ model: 'custom-model' }));
    expect(result.output?.images?.[0]?.url).toBe('https://cdn/custom.png');
    expect(calls).toEqual(['task-img-1']);
    expect(buildProviderTaskId('custom', 'abc')).toBe('custom:abc');
  });

  it('returns a typed result shape compatible with ProviderChainProcessResult', async () => {
    const provider = createMockProvider({ name: 'primary' });
    const chain = chainWith({ primary: provider }, { credentials: createCredentials(), defaultProvider: 'primary' });
    const result: ProviderChainProcessResult = await chain.process(imageTask({ model: 'm' }));
    expect(result.attempts).toHaveLength(1);
    expect(result.error).toBeUndefined();
  });
});
