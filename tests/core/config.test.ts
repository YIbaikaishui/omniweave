import { describe, expect, it } from 'vitest';
import {
  JsonModelCatalog,
  ProviderChain,
  createClient,
  defineConfig,
  resolveCatalog,
  type AIProvider,
  type ProviderTask,
} from '../../src/index';
import { createMockProvider } from '../../src/testing/index';
import { createCredentials, createTestCatalog, imageTask, videoTask } from '../helpers';

describe('defineConfig and resolveCatalog', () => {
  it('defaults to env credentials, all builtins and no catalog', () => {
    const config = defineConfig({ env: { ARK_API_KEY: 'env-key' } });
    expect(config.credentials.resolve('ark').apiKey).toBe('env-key');
    expect(config.catalog).toBeUndefined();
    expect(config.builtins).toEqual(['ark', 'wanx', 'llms-best', 'agnes', 'sensenova', 'minimax']);
  });

  it('keeps a supplied credential resolver and allows disabling builtins', () => {
    const credentials = createCredentials();
    const config = defineConfig({ credentials, builtins: false });
    expect(config.credentials).toBe(credentials);
    expect(config.builtins).toBe(false);
  });

  it('normalizes catalog inputs into a ModelCatalog', () => {
    expect(resolveCatalog(undefined)).toBeUndefined();
    const fromObject = resolveCatalog({ models: [{ id: 'a' }] });
    expect(fromObject).toBeInstanceOf(JsonModelCatalog);
    const fromArray = resolveCatalog([{ id: 'b' }]);
    expect(fromArray?.getVideoModelConfig('b')?.id).toBe('b');
    const fromFile = resolveCatalog('tests/fixtures/catalog.json');
    expect(fromFile?.getModelCost('demo-video')).toBe(7);
    const existing = createTestCatalog();
    expect(resolveCatalog(existing)).toBe(existing);

    const config = defineConfig({ catalog: existing });
    expect(config.catalog).toBe(existing);
  });
});

describe('createClient', () => {
  it('builds a registry, chain and runner with builtins disabled or selected', () => {
    const client = createClient({ credentials: createCredentials(), builtins: ['minimax'] });
    expect(client.registry.names()).toEqual(['minimax']);
    expect(client.chain).toBeInstanceOf(ProviderChain);

    const all = createClient({ credentials: createCredentials() });
    expect(all.registry.names()).toHaveLength(6);
  });

  it('runs synchronously through a direct provider and exposes process/queryStatus/cancel', async () => {
    const provider = createMockProvider({
      name: 'mock',
      processResults: [{ output: { images: [{ url: 'https://cdn/sync.png' }] } }],
    });
    const client = createClient({
      credentials: createCredentials({ mock: { apiKey: 'mock-key' } }),
      builtins: false,
      providers: { mock: provider },
      defaultProvider: 'mock',
    });

    const task = imageTask({ model: 'any-model' });
    const processed = await client.process(task);
    expect(processed.output?.images?.[0]?.url).toBe('https://cdn/sync.png');

    const runResult = await client.run(task);
    expect(runResult.status).toBe('SUCCEEDED');
    expect(runResult.output?.images?.[0]?.url).toBe('https://cdn/sync.png');
  });

  it('runs asynchronously through a catalog-backed chain and forwards chain guardrails', async () => {
    const provider = createMockProvider({
      name: 'llms-best',
      processResults: [{ providerTaskId: 'remote-1' }],
      statusSequence: [
        { status: 'RUNNING' },
        {
          status: 'SUCCEEDED',
          output: { video: { url: 'https://cdn/final.mp4', duration: 5, size: '720p' } },
        },
      ],
    });
    const client = createClient({
      credentials: createCredentials(),
      catalog: createTestCatalog(),
      builtins: false,
      providers: { 'llms-best': provider },
    });

    const result = await client.run(
      videoTask({ input: { prompt: 'night scene', duration: 5, resolution: '720p' } }),
      { pollIntervalMs: 1, maxPollIntervalMs: 4, sleep: async () => undefined },
    );

    expect(result.status).toBe('SUCCEEDED');
    expect(result.providerTaskId).toBe('llms-best:remote-1');
    expect(result.output?.video?.url).toBe('https://cdn/final.mp4');
    expect(result.attempts).toHaveLength(1);
    expect(provider.calls.queryStatus).toHaveLength(2);

    const status = await client.queryStatus('llms-best:remote-1', videoTask());
    expect(status.status).toBe('SUCCEEDED');
    expect(await client.cancel('llms-best:remote-1', videoTask())).toBe(true);
  });

  it('passes maxAttempts and budgetPoints from run options into the chain', async () => {
    const provider = createMockProvider({
      name: 'llms-best',
      processResults: [
        { error: { code: 'UNAVAILABLE', message: 'HTTP 503', recoverability: 'recoverable' } },
      ],
    });
    const client = createClient({
      credentials: createCredentials(),
      catalog: createTestCatalog(),
      builtins: false,
      providers: { 'llms-best': provider },
    });

    const limited = await client.run(
      videoTask({ input: { prompt: 'x', duration: 5, resolution: '720p' } }),
      { maxAttempts: 1 },
    );
    expect(limited.status).toBe('FAILED');
    expect(limited.error?.code).toBe('RETRY_LIMIT_EXCEEDED');
    // maxAttempts=1 stops at the second binding before calling it, so still only one call.
    expect(provider.calls.process).toHaveLength(1);

    const overBudget = await client.run(
      videoTask({ input: { prompt: 'x', duration: 5, resolution: '720p' } }),
      { budgetPoints: 1 },
    );
    expect(overBudget.error?.code).toBe('TASK_BUDGET_EXCEEDED');
  });

  it('accepts an already resolved config and a custom CostCalculator', async () => {
    const events: Array<{ estimatedCost: number }> = [];
    const resolved = defineConfig({
      credentials: createCredentials(),
      builtins: false,
      providers: { mock: createMockProvider({ name: 'mock' }) },
      defaultProvider: 'mock',
      usageRecorder: { record: (event) => events.push(event) },
      costCalculator: ({ unitPrice }) => unitPrice + 5,
    });
    const client = createClient(resolved);
    expect(client.config.catalog).toBeUndefined();
    const result = await client.run(imageTask({ model: 'm' }) as ProviderTask);
    expect(result.status).toBe('SUCCEEDED');
    expect(events[0]?.estimatedCost).toBe(5);
  });

  it('fails a remote FAILED task over to the backup tier when enabled on run()', async () => {
    const primary = createMockProvider({
      name: 'primary',
      processResults: [{ providerTaskId: 'remote-primary' }],
      statusSequence: [
        {
          status: 'FAILED',
          error: {
            code: 'PROVIDER_UNAVAILABLE',
            message: 'remote died',
            recoverability: 'terminal',
          },
        },
      ],
    });
    const backup = createMockProvider({
      name: 'backup',
      processResults: [{ providerTaskId: 'remote-backup' }],
      statusSequence: [
        {
          status: 'SUCCEEDED',
          output: { video: { url: 'https://cdn/backup.mp4', duration: 5, size: '720p' } },
        },
      ],
    });
    const client = createClient({
      builtins: false,
      providers: { primary, backup },
      credentials: createCredentials({
        backup: { apiKey: 'backup-key', baseUrl: 'https://backup.example' },
      }),
      catalog: {
        models: [
          {
            id: 'failover-model',
            cost: 12,
            providerChain: [
              {
                providerName: 'primary',
                providerModel: 'p',
                taskTypes: ['VIDEO_GENERATION'],
                priority: 1,
                enabled: true,
              },
              {
                providerName: 'backup',
                providerModel: 'b',
                taskTypes: ['VIDEO_GENERATION'],
                priority: 2,
                enabled: true,
              },
            ],
          },
        ],
      },
    });
    const task = videoTask({
      model: 'failover-model',
      input: { prompt: 'x', duration: 5, resolution: '720p' },
    });

    const off = await client.run(task, { pollIntervalMs: 1, sleep: async () => undefined });
    expect(off.status).toBe('FAILED');
    expect(backup.calls.process).toHaveLength(0);

    const on = await client.run(task, {
      pollIntervalMs: 1,
      sleep: async () => undefined,
      failoverOnTaskFailure: true,
    });
    expect(on.status).toBe('SUCCEEDED');
    expect(on.providerTaskId).toBe('backup:remote-backup');
    expect(backup.calls.process).toHaveLength(1);
  });

  it('supports plugin-registered providers created with defineProvider', async () => {
    const client = createClient({
      credentials: createCredentials({ echo: { apiKey: 'echo-key' } }),
      builtins: false,
      defaultProvider: 'echo',
      plugins: [
        {
          name: 'echo',
          create: (context): AIProvider => ({
            process: async (task) => ({
              output: {
                video: {
                  url: `https://cdn/${context.credentials.resolve('echo').apiKey || 'nokey'}/${task.id}.mp4`,
                  duration: 1,
                  size: '1x1',
                },
              },
            }),
          }),
        },
      ],
    });
    const result = await client.process(videoTask({ model: 'echo-model' }));
    expect(result.output?.video?.url).toBe('https://cdn/echo-key/task-video-1.mp4');
  });
});
