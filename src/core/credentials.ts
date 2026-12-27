import type {
  CredentialProvider,
  ResolvedProviderCredential,
} from './types';

export interface ProviderCredentialDefaults {
  apiKeyEnv: string;
  baseUrlEnv: string;
  defaultBaseUrl: string;
}

/** Built-in environment variable names and default base URLs for the six bundled providers. */
export const PROVIDER_CREDENTIAL_DEFAULTS: Readonly<
  Record<string, ProviderCredentialDefaults>
> = {
  ark: {
    apiKeyEnv: 'ARK_API_KEY',
    baseUrlEnv: 'ARK_BASE_URL',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
  },
  agnes: {
    apiKeyEnv: 'AGNES_API_KEY',
    baseUrlEnv: 'AGNES_BASE_URL',
    defaultBaseUrl: 'https://apihub.agnes-ai.com/v1',
  },
  sensenova: {
    apiKeyEnv: 'SENSENOVA_API_KEY',
    baseUrlEnv: 'SENSENOVA_BASE_URL',
    defaultBaseUrl: 'https://token.sensenova.cn/v1',
  },
  'llms-best': {
    apiKeyEnv: 'LLMS_BEST_API_KEY',
    baseUrlEnv: 'LLMS_BEST_BASE_URL',
    defaultBaseUrl: 'https://api.llms.best/v1',
  },
  wanx: {
    apiKeyEnv: 'BAILIAN_API_KEY',
    baseUrlEnv: 'BAILIAN_BASE_URL',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
  },
  minimax: {
    apiKeyEnv: 'MINIMAX_API_KEY',
    baseUrlEnv: 'MINIMAX_BASE_URL',
    defaultBaseUrl: 'https://api.minimax.chat/v1',
  },
};

export interface EnvCredentialProviderOptions {
  /** Environment map. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Per-provider overrides for env variable names and default base URLs. */
  defaults?: Record<string, Partial<ProviderCredentialDefaults>>;
}

function envKeyForProvider(providerName: string): string {
  const normalized = providerName
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${normalized || 'PROVIDER'}_API_KEY`;
}

function trimmed(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolves credentials from environment variables and built-in defaults.
 *
 * API key env variable: provider override, built-in default, or `<NAME>_API_KEY`.
 * Base URL: env variable value, then the provider's default base URL.
 */
export class EnvCredentialProvider implements CredentialProvider {
  private readonly env: Record<string, string | undefined>;
  private readonly defaults: Record<string, Partial<ProviderCredentialDefaults>>;

  constructor(options: EnvCredentialProviderOptions = {}) {
    this.env = options.env ?? process.env;
    this.defaults = {
      ...PROVIDER_CREDENTIAL_DEFAULTS,
      ...(options.defaults ?? {}),
    };
  }

  resolve(providerName: string): ResolvedProviderCredential {
    const defaults = this.defaults[providerName] ?? this.defaults[providerName.trim()];
    const apiKeyEnv = defaults?.apiKeyEnv || envKeyForProvider(providerName);
    const baseUrlEnv = defaults?.baseUrlEnv;
    const envBaseUrl = baseUrlEnv ? trimmed(this.env[baseUrlEnv]) : '';

    return {
      apiKey: trimmed(this.env[apiKeyEnv]),
      baseUrl: envBaseUrl || defaults?.defaultBaseUrl || '',
    };
  }

  hasCredentials(providerName: string): boolean {
    return Boolean(this.resolve(providerName).apiKey);
  }
}

export interface ProviderCredentialResolverOptions {
  env?: Record<string, string | undefined>;
  defaults?: Record<string, Partial<ProviderCredentialDefaults>>;
  /** Custom resolvers consulted in order, before environment variables. */
  providers?: CredentialProvider[];
  /** Explicit credentials keyed by provider name. Highest priority. */
  explicit?: Record<string, Partial<ResolvedProviderCredential>>;
  /** Optional dynamic explicit-credential lookup keyed by provider name. */
  getExplicit?: (providerName: string) => Partial<ResolvedProviderCredential> | undefined;
}

function safeResolve(
  provider: CredentialProvider,
  providerName: string,
): Partial<ResolvedProviderCredential> {
  try {
    return provider.resolve(providerName);
  } catch {
    return {};
  }
}

/**
 * Layered credential resolver.
 *
 * Priority per field (highest first):
 * 1. explicit credentials;
 * 2. custom credential providers, in order;
 * 3. environment variables;
 * 4. built-in default base URL table.
 */
export class ProviderCredentialResolver implements CredentialProvider {
  private readonly envProvider: EnvCredentialProvider;
  private readonly customProviders: CredentialProvider[];
  private readonly explicit?: Record<string, Partial<ResolvedProviderCredential>>;
  private readonly getExplicit?: (providerName: string) => Partial<ResolvedProviderCredential> | undefined;

  constructor(options: ProviderCredentialResolverOptions | CredentialProvider = {}) {
    if (typeof (options as CredentialProvider).resolve === 'function') {
      this.envProvider = new EnvCredentialProvider();
      this.customProviders = [options as CredentialProvider];
      return;
    }
    const opts = options as ProviderCredentialResolverOptions;
    this.envProvider = new EnvCredentialProvider({
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.defaults !== undefined ? { defaults: opts.defaults } : {}),
    });
    this.customProviders = opts.providers ?? [];
    if (opts.explicit !== undefined) this.explicit = opts.explicit;
    if (opts.getExplicit !== undefined) this.getExplicit = opts.getExplicit;
  }

  resolve(providerName: string): ResolvedProviderCredential {
    const explicit = this.explicit?.[providerName] ?? this.getExplicit?.(providerName) ?? {};
    const envCredential = this.envProvider.resolve(providerName);

    let customApiKey = '';
    let customBaseUrl = '';
    for (const provider of this.customProviders) {
      const resolved = safeResolve(provider, providerName);
      if (!customApiKey) customApiKey = trimmed(resolved.apiKey);
      if (!customBaseUrl) customBaseUrl = trimmed(resolved.baseUrl);
      if (customApiKey && customBaseUrl) break;
    }

    return {
      apiKey: trimmed(explicit.apiKey) || customApiKey || trimmed(envCredential.apiKey),
      baseUrl: trimmed(explicit.baseUrl) || customBaseUrl || trimmed(envCredential.baseUrl),
    };
  }

  hasCredentials(providerName: string): boolean {
    return Boolean(this.resolve(providerName).apiKey);
  }
}

export { ProviderCredentialResolver as CredentialResolver };
