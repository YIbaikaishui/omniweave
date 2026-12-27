import { describe, expect, it } from 'vitest';
import { ProviderChain, ProviderRegistry } from '../src/index';
import {
  AUDIO_MODEL_CONFIG_PORT,
  GENERATION_USAGE_RECORDER_PORT,
  LLM_PROVIDER_CONFIG_PORT,
  OMNIWEAVE_CHAIN,
  OMNIWEAVE_OPTIONS,
  OMNIWEAVE_PROVIDER_CHAIN,
  OMNIWEAVE_PROVIDER_REGISTRY,
  OmniweaveModule,
  PROVIDER_CONFIG_PORT,
  PROVIDER_MODEL_CONFIG_PORT,
  type OmniweaveModuleAsyncOptions,
  type OmniweaveModuleOptions,
} from '../src/nest/index';
import { createCredentials } from './helpers';

interface ProviderLike {
  provide?: unknown;
  useValue?: unknown;
  useFactory?: (...args: unknown[]) => unknown;
  inject?: unknown[];
}

function buildStack(): { registry: ProviderRegistry; chain: ProviderChain } {
  const registry = ProviderRegistry.withBuiltins({ credentials: createCredentials() });
  const chain = new ProviderChain({ providers: registry, credentials: createCredentials() });
  return { registry, chain };
}

describe('NestJS adapter tokens', () => {
  it('keeps the five legacy compatibility tokens with their original names', () => {
    expect(PROVIDER_CONFIG_PORT.description).toBe('PROVIDER_CONFIG_PORT');
    expect(PROVIDER_MODEL_CONFIG_PORT.description).toBe('PROVIDER_MODEL_CONFIG_PORT');
    expect(LLM_PROVIDER_CONFIG_PORT.description).toBe('LLM_PROVIDER_CONFIG_PORT');
    expect(AUDIO_MODEL_CONFIG_PORT.description).toBe('AUDIO_MODEL_CONFIG_PORT');
    expect(GENERATION_USAGE_RECORDER_PORT.description).toBe('GENERATION_USAGE_RECORDER_PORT');
    const all = new Set([
      PROVIDER_CONFIG_PORT,
      PROVIDER_MODEL_CONFIG_PORT,
      LLM_PROVIDER_CONFIG_PORT,
      AUDIO_MODEL_CONFIG_PORT,
      GENERATION_USAGE_RECORDER_PORT,
    ]);
    expect(all.size).toBe(5);
  });

  it('exports module tokens and a short chain alias', () => {
    expect(OMNIWEAVE_CHAIN).toBe(OMNIWEAVE_PROVIDER_CHAIN);
    expect(new Set([OMNIWEAVE_OPTIONS, OMNIWEAVE_PROVIDER_REGISTRY, OMNIWEAVE_PROVIDER_CHAIN]).size).toBe(3);
  });
});

describe('OmniweaveModule', () => {
  it('forRoot exposes the registry and chain under injectable tokens', () => {
    const { registry, chain } = buildStack();
    const options: OmniweaveModuleOptions = { registry, chain };
    const dynamic = OmniweaveModule.forRoot(options);

    expect(dynamic.module).toBe(OmniweaveModule);
    expect(dynamic.global).toBe(false);
    expect(dynamic.exports).toEqual([
      OMNIWEAVE_OPTIONS,
      OMNIWEAVE_PROVIDER_REGISTRY,
      OMNIWEAVE_PROVIDER_CHAIN,
    ]);
    const providers = (dynamic.providers ?? []) as ProviderLike[];
    expect(providers).toHaveLength(3);
    expect(providers.find((p) => p.provide === OMNIWEAVE_OPTIONS)?.useValue).toBe(options);
    expect(providers.find((p) => p.provide === OMNIWEAVE_PROVIDER_REGISTRY)?.useValue).toBe(registry);
    expect(providers.find((p) => p.provide === OMNIWEAVE_PROVIDER_CHAIN)?.useValue).toBe(chain);
  });

  it('forRoot supports global modules', () => {
    const { registry, chain } = buildStack();
    expect(OmniweaveModule.forRoot({ registry, chain, isGlobal: true }).global).toBe(true);
  });

  it('forRootAsync resolves options through the factory and forwards imports/inject', async () => {
    const { registry, chain } = buildStack();
    const options: OmniweaveModuleOptions = { registry, chain };
    const useFactory = async (): Promise<OmniweaveModuleOptions> => options;
    const asyncOptions: OmniweaveModuleAsyncOptions = {
      imports: [],
      inject: ['CONFIG'],
      useFactory,
      isGlobal: true,
    };
    const dynamic = OmniweaveModule.forRootAsync(asyncOptions);

    expect(dynamic.module).toBe(OmniweaveModule);
    expect(dynamic.global).toBe(true);
    expect(dynamic.imports).toEqual([]);
    const providers = (dynamic.providers ?? []) as ProviderLike[];
    expect(providers).toHaveLength(3);

    const optionsProvider = providers.find((p) => p.provide === OMNIWEAVE_OPTIONS);
    expect(optionsProvider?.inject).toEqual(['CONFIG']);
    const resolved = await optionsProvider?.useFactory?.();
    expect(resolved).toBe(options);

    const registryProvider = providers.find((p) => p.provide === OMNIWEAVE_PROVIDER_REGISTRY);
    const chainProvider = providers.find((p) => p.provide === OMNIWEAVE_PROVIDER_CHAIN);
    expect(registryProvider?.inject).toEqual([OMNIWEAVE_OPTIONS]);
    expect(registryProvider?.useFactory?.(options)).toBe(registry);
    expect(chainProvider?.useFactory?.(options)).toBe(chain);
  });

  it('forRootAsync works without imports or inject arrays', () => {
    const { registry, chain } = buildStack();
    const dynamic = OmniweaveModule.forRootAsync({
      useFactory: () => ({ registry, chain }),
    });
    expect(dynamic.global).toBe(false);
    expect('imports' in dynamic).toBe(false);
    const providers = (dynamic.providers ?? []) as ProviderLike[];
    expect(providers.find((p) => p.provide === OMNIWEAVE_OPTIONS)?.inject).toEqual([]);
  });
});
