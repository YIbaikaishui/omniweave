import { describe, expect, it } from 'vitest';
import {
  EnvCredentialProvider,
  PROVIDER_CREDENTIAL_DEFAULTS,
  ProviderCredentialResolver,
  type CredentialProvider,
} from '../../src/index';

describe('EnvCredentialProvider', () => {
  it('loads API keys and base URLs from the built-in env names', () => {
    const provider = new EnvCredentialProvider({
      env: {
        ARK_API_KEY: ' ark-key ',
        ARK_BASE_URL: 'https://ark.override/v3',
        BAILIAN_API_KEY: 'bailian-key',
        MINIMAX_BASE_URL: 'https://minimax.override/v1 ',
      },
    });

    expect(provider.resolve('ark')).toEqual({
      apiKey: 'ark-key',
      baseUrl: 'https://ark.override/v3',
    });
    expect(provider.resolve('wanx')).toEqual({
      apiKey: 'bailian-key',
      baseUrl: PROVIDER_CREDENTIAL_DEFAULTS.wanx?.defaultBaseUrl,
    });
    expect(provider.resolve('minimax')).toEqual({
      apiKey: '',
      baseUrl: 'https://minimax.override/v1',
    });
    expect(provider.hasCredentials('ark')).toBe(true);
    expect(provider.hasCredentials('minimax')).toBe(false);
  });

  it('falls back to <NAME>_API_KEY and empty base URL for unknown providers', () => {
    const provider = new EnvCredentialProvider({
      env: { MY_CUSTOM_PROVIDER_API_KEY: 'custom-key' },
    });
    expect(provider.resolve('my-custom-provider')).toEqual({
      apiKey: 'custom-key',
      baseUrl: '',
    });
    expect(provider.resolve('')).toEqual({ apiKey: '', baseUrl: '' });
  });

  it('supports per-provider env name and default base URL overrides', () => {
    const provider = new EnvCredentialProvider({
      env: { CUSTOM_KEY: 'k', CUSTOM_URL: '' },
      defaults: {
        ark: {
          apiKeyEnv: 'CUSTOM_KEY',
          baseUrlEnv: 'CUSTOM_URL',
          defaultBaseUrl: 'https://ark.custom/api',
        },
      },
    });
    expect(provider.resolve('ark')).toEqual({
      apiKey: 'k',
      baseUrl: 'https://ark.custom/api',
    });
  });
});

describe('ProviderCredentialResolver', () => {
  it('applies explicit > custom resolver > env > defaults priority per field', () => {
    const custom: CredentialProvider = {
      resolve: (name) =>
        name === 'ark'
          ? { apiKey: 'custom-key', baseUrl: 'https://custom.example' }
          : name === 'unknown'
            ? { apiKey: 'generic-custom', baseUrl: 'https://generic.example' }
            : {},
    };
    const failing: CredentialProvider = {
      resolve: () => {
        throw new Error('resolver exploded');
      },
    };
    const resolver = new ProviderCredentialResolver({
      env: { ARK_API_KEY: 'env-key', BAILIAN_API_KEY: 'env-wanx' },
      providers: [failing, custom],
      explicit: { ark: { apiKey: ' explicit-key ' } },
    });

    expect(resolver.resolve('ark')).toEqual({
      apiKey: 'explicit-key',
      baseUrl: 'https://custom.example',
    });
    expect(resolver.resolve('wanx')).toEqual({
      apiKey: 'env-wanx',
      baseUrl: PROVIDER_CREDENTIAL_DEFAULTS.wanx?.defaultBaseUrl,
    });
    expect(resolver.resolve('unknown')).toEqual({
      apiKey: 'generic-custom',
      baseUrl: 'https://generic.example',
    });
    expect(resolver.hasCredentials('ark')).toBe(true);
    expect(resolver.hasCredentials('unknown')).toBe(true);
  });

  it('falls back to environment and built-in defaults when explicit/custom fields are blank', () => {
    const resolver = new ProviderCredentialResolver({
      env: { ARK_API_KEY: ' env-key ', SENSENOVA_API_KEY: 'sn-key' },
      providers: [{ resolve: () => ({ apiKey: '  ', baseUrl: '' }) }],
      explicit: { ark: { apiKey: ' ', baseUrl: '' } },
    });
    expect(resolver.resolve('ark')).toEqual({
      apiKey: 'env-key',
      baseUrl: PROVIDER_CREDENTIAL_DEFAULTS.ark?.defaultBaseUrl,
    });
    expect(resolver.resolve('sensenova').apiKey).toBe('sn-key');
    expect(resolver.resolve('agnes')).toEqual({
      apiKey: '',
      baseUrl: PROVIDER_CREDENTIAL_DEFAULTS.agnes?.defaultBaseUrl,
    });
    expect(resolver.hasCredentials('agnes')).toBe(false);
  });

  it('supports dynamic explicit lookups', () => {
    const resolver = new ProviderCredentialResolver({
      env: { ARK_API_KEY: 'env-key' },
      getExplicit: (name) =>
        name === 'ark' ? { apiKey: 'dynamic-key', baseUrl: 'https://dynamic.example' } : undefined,
    });
    expect(resolver.resolve('ark')).toEqual({
      apiKey: 'dynamic-key',
      baseUrl: 'https://dynamic.example',
    });
  });

  it('accepts a single custom CredentialProvider directly', () => {
    const resolver = new ProviderCredentialResolver({
      resolve: () => ({ apiKey: 'single-key', baseUrl: 'https://single.example' }),
    });
    expect(resolver.resolve('anything')).toEqual({
      apiKey: 'single-key',
      baseUrl: 'https://single.example',
    });
  });

  it('ships defaults for all six bundled providers', () => {
    expect(Object.keys(PROVIDER_CREDENTIAL_DEFAULTS).sort()).toEqual([
      'agnes',
      'ark',
      'llms-best',
      'minimax',
      'sensenova',
      'wanx',
    ]);
  });
});
