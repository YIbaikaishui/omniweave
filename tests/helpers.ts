import {
  JsonModelCatalog,
  ProviderCredentialResolver,
  type ModelCatalogConfig,
  type ProviderRuntimeOptions,
  type ProviderTask,
  type RetryConfig,
} from '../src/index';

export const ZERO_RETRY: RetryConfig = {
  maxRetries: 0,
  baseDelay: 0,
  maxDelay: 0,
  jitter: 0,
};

export const FAST_RETRY: RetryConfig = {
  maxRetries: 3,
  baseDelay: 0,
  maxDelay: 0,
  jitter: 0,
};

export const BASE_URLS: Record<string, string> = {
  ark: 'https://ark.example.com/api/v3',
  wanx: 'https://wanx.example',
  'llms-best': 'https://api.llms.best/v1',
  agnes: 'https://agnes.example',
  sensenova: 'https://sensenova.example',
  minimax: 'https://minimax.example',
};

export function createCredentials(
  overrides: Record<string, { apiKey?: string; baseUrl?: string }> = {},
): ProviderCredentialResolver {
  const defaultExplicit: Record<string, { apiKey: string; baseUrl: string }> = {};
  for (const [name, baseUrl] of Object.entries(BASE_URLS)) {
    defaultExplicit[name] = { apiKey: `${name}-key`, baseUrl };
  }
  for (const name of ['primary', 'secondary', 'first-frame', 'reference', 'custom', 'mock', 'echo', 'only']) {
    defaultExplicit[name] = { apiKey: `${name}-key`, baseUrl: `https://${name}.example` };
  }
  const explicit: Record<string, { apiKey?: string; baseUrl?: string }> = { ...defaultExplicit };
  for (const [name, value] of Object.entries(overrides)) {
    explicit[name] = { ...explicit[name], ...value };
  }
  return new ProviderCredentialResolver({ explicit, env: {} });
}

export function providerOptions(
  overrides: Partial<ProviderRuntimeOptions> = {},
): ProviderRuntimeOptions {
  return {
    credentials: createCredentials(),
    retry: FAST_RETRY,
    sleep: async () => undefined,
    timeoutMs: 2000,
    ...overrides,
  };
}

export const CATALOG_CONFIG: ModelCatalogConfig = {
  defaultTimeoutMs: 5000,
  models: [
    {
      id: 'seedance-2',
      name: 'Seedance 2.0',
      cost: 12,
      resolution_options: [
        {
          value: '480p',
          label: '480P',
          cost: 8,
          provider_model: 'seedance-2.5-480p',
        },
        {
          value: '720p',
          label: '720P',
          cost: 12,
          provider_model: 'seedance-2-pro-720p',
        },
        {
          value: '1080p',
          label: '1080P',
          cost: 16,
          provider_model: 'seedance-2-1080p',
        },
        { value: '2k', label: '2K', cost: 20, provider_model: 'seedance-2-2k' },
        { value: '4k', label: '4K', cost: 24, provider_model: 'seedance-2-4k' },
      ],
      providerChain: [
        {
          providerName: 'llms-best',
          providerModel: 'seedance-2-pro-720p',
          routeMode: 'first-last-frame-image-to-video',
          taskTypes: ['IMAGE_TO_VIDEO'],
          priority: 0,
          enabled: true,
          supportedResolutions: ['480p', '720p', '1080p'],
          supportsReferenceVideo: false,
          supportsReferenceAudio: false,
        },
        {
          providerName: 'llms-best',
          providerModel: 'seedance-2-pro-720p',
          taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
          priority: 1,
          enabled: true,
          supportedResolutions: ['720p'],
        },
        {
          providerName: 'llms-best',
          providerModel: 'seedance-2-720p',
          taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
          priority: 2,
          enabled: true,
          resolutionProviderModels: {
            '480p': 'seedance-2.5-480p',
            '720p': 'seedance-2-pro-720p',
            '1080p': 'seedance-2-1080p',
            '2k': 'seedance-2-2k',
            '4k': 'seedance-2-4k',
          },
        },
        {
          providerName: 'ark',
          providerModel: 'doubao-seedance-2-0-260128',
          taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
          priority: 3,
          enabled: true,
          supportedResolutions: ['480p', '720p', '1080p'],
        },
      ],
    },
    {
      id: 'seedance-2-cheap',
      name: 'Seedance 2.0 Cheap',
      cost: 12,
      providerChain: [
        {
          providerName: 'llms-best',
          providerModel: 'seedance-2-cheap',
          taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
          priority: 1,
          enabled: true,
        },
      ],
    },
    {
      id: 'gpt-image-5.4-flare',
      name: 'Image Model',
      cost: 3,
      providerChain: [
        {
          providerName: 'llms-best',
          providerModel: 'gpt-image-2-broken',
          taskTypes: ['IMAGE_GENERATION'],
          priority: 1,
          enabled: true,
        },
        {
          providerName: 'ark',
          providerModel: 'doubao-seedream-5-0-260128',
          taskTypes: ['IMAGE_GENERATION'],
          priority: 2,
          enabled: true,
        },
      ],
    },
    {
      id: 'seedream-3.0',
      name: 'Seedream 3.0',
      cost: 4,
      providerChain: [
        {
          providerName: 'ark',
          providerModel: 'doubao-seedream-3-0',
          taskTypes: ['IMAGE_GENERATION'],
          priority: 1,
          enabled: true,
        },
      ],
    },
    {
      id: 'ark-vs-llms',
      cost: 5,
      providerChain: [
        {
          providerName: 'ark',
          providerModel: 'ark-model',
          taskTypes: ['VIDEO_GENERATION'],
          priority: 1,
          enabled: true,
          supportedResolutions: ['720p'],
        },
        {
          providerName: 'llms-best',
          providerModel: 'llms-model',
          taskTypes: ['VIDEO_GENERATION'],
          priority: 2,
          enabled: true,
        },
      ],
    },
    {
      id: 'wan2.7',
      name: 'Wan 2.7',
      cost: 10,
      resolution_options: [
        { value: '720p', label: '720P', cost: 10 },
        { value: '1080p', label: '1080P', cost: 10 },
      ],
      variants: [
        {
          id: 'wan2.7-t2v',
          cost: 10,
          routeMode: 'text-to-video',
          taskTypes: ['VIDEO_GENERATION'],
          priority: 1,
          providerChain: [
            {
              providerName: 'wanx',
              providerModel: 'wan2.7-t2v',
              priority: 1,
              enabled: true,
              taskTypes: [],
              supportedResolutions: ['480p', '720p', '1080p'],
            },
          ],
        },
        {
          id: 'wan2.7-i2v',
          cost: 10,
          routeMode: 'first-frame-image-to-video',
          taskTypes: ['IMAGE_TO_VIDEO'],
          priority: 1,
          providerChain: [
            {
              providerName: 'wanx',
              providerModel: 'wan2.7-i2v',
              priority: 1,
              enabled: true,
              taskTypes: [],
              supportedResolutions: ['720p', '1080p'],
            },
          ],
        },
        {
          id: 'wan2.7-r2v',
          cost: 10,
          routeMode: 'reference-to-video',
          taskTypes: ['IMAGE_TO_VIDEO'],
          priority: 3,
          providerChain: [
            {
              providerName: 'wanx',
              providerModel: 'wan2.7-r2v',
              priority: 1,
              enabled: true,
              taskTypes: [],
              supportedResolutions: ['480p', '720p'],
            },
          ],
        },
        {
          id: 'wan2.7-videoedit',
          cost: 10,
          routeMode: 'video-edit',
          taskTypes: ['VIDEO_TO_VIDEO'],
          priority: 4,
          providerChain: [
            {
              providerName: 'wanx',
              providerModel: 'wan2.7-videoedit',
              priority: 1,
              enabled: true,
              taskTypes: [],
              supportedResolutions: ['720p', '1080p'],
            },
          ],
        },
      ],
    },
    {
      id: 'happyhorse-1.0',
      name: 'HappyHorse 1.0',
      cost: 10,
      variants: [
        {
          id: 'happyhorse-1.0-t2v',
          cost: 10,
          routeMode: 'text-to-video',
          taskTypes: ['VIDEO_GENERATION'],
          priority: 2,
          providerChain: [
            {
              providerName: 'wanx',
              providerModel: 'happyhorse-1.0-t2v',
              priority: 1,
              enabled: true,
              taskTypes: [],
              supportedResolutions: ['720p', '1080p'],
            },
          ],
        },
        {
          id: 'happyhorse-1.0-i2v',
          cost: 10,
          routeMode: 'first-frame-image-to-video',
          taskTypes: ['IMAGE_TO_VIDEO'],
          priority: 2,
          providerChain: [
            {
              providerName: 'wanx',
              providerModel: 'happyhorse-1.0-i2v',
              priority: 1,
              enabled: true,
              taskTypes: [],
              supportedResolutions: ['720p', '1080p'],
            },
          ],
        },
        {
          id: 'happyhorse-1.0-r2v',
          cost: 10,
          routeMode: 'reference-to-video',
          taskTypes: ['IMAGE_TO_VIDEO'],
          priority: 3,
          providerChain: [
            {
              providerName: 'wanx',
              providerModel: 'happyhorse-1.0-r2v',
              priority: 1,
              enabled: true,
              taskTypes: [],
              supportedResolutions: ['720p', '1080p'],
              supportsReferenceVideo: false,
              supportsReferenceAudio: false,
            },
          ],
        },
        {
          id: 'happyhorse-1.0-video-edit',
          cost: 10,
          routeMode: 'video-edit',
          taskTypes: ['VIDEO_TO_VIDEO'],
          priority: 5,
          providerChain: [
            {
              providerName: 'wanx',
              providerModel: 'happyhorse-1.0-video-edit',
              priority: 1,
              enabled: true,
              taskTypes: [],
              supportedResolutions: ['720p', '1080p'],
            },
          ],
        },
      ],
    },
  ],
};

export function createTestCatalog(): JsonModelCatalog {
  return new JsonModelCatalog(CATALOG_CONFIG);
}

export function imageTask(overrides: Partial<ProviderTask> = {}): ProviderTask {
  return {
    id: 'task-img-1',
    type: 'IMAGE_GENERATION',
    model: 'gpt-image-5.4-flare',
    input: { prompt: 'A ceramic coffee cup on a windowsill', n: 1 },
    ...overrides,
  };
}

export function videoTask(overrides: Partial<ProviderTask> = {}): ProviderTask {
  return {
    id: 'task-video-1',
    type: 'VIDEO_GENERATION',
    model: 'seedance-2',
    input: { prompt: 'A cat on a windowsill, slow camera push', duration: 5 },
    ...overrides,
  };
}

export const HTML_BODY =
  '<!doctype html><html><head><title>SPA fallback</title></head><body>upstream gateway</body></html>';
