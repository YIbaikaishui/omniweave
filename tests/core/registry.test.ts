import { describe, expect, it } from 'vitest';
import {
  AgnesProvider,
  ArkProvider,
  BUILTIN_PROVIDER_NAMES,
  ErrorCode,
  LlmsBestProvider,
  MiniMaxTtsProvider,
  ProviderRegistry,
  SensenovaProvider,
  WanxProvider,
  defineProvider,
} from '../../src/index';
import { createMockProvider } from '../../src/testing/index';
import { createCredentials } from '../helpers';

describe('defineProvider', () => {
  it('accepts (name, factory) and a definition object', () => {
    const factory = () => createMockProvider({ name: 'custom' });
    expect(defineProvider(' custom ', factory)).toEqual({ name: 'custom', create: factory });
    expect(defineProvider({ name: ' boxed ', create: factory })).toEqual({
      name: 'boxed',
      create: factory,
    });
  });

  it('rejects empty names and missing factories', () => {
    expect(() => defineProvider('   ', () => createMockProvider())).toThrow(TypeError);
    expect(() => defineProvider('x', undefined as never)).toThrow(/requires a factory/);
    expect(() => defineProvider({ name: 'x', create: undefined as never })).toThrow(TypeError);
  });
});

describe('ProviderRegistry', () => {
  it('registers all six bundled providers with one call', () => {
    const registry = ProviderRegistry.withBuiltins({ credentials: createCredentials() });
    expect(registry.names().sort()).toEqual([...BUILTIN_PROVIDER_NAMES].sort());
    expect(registry.resolveByName('ark')).toBeInstanceOf(ArkProvider);
    expect(registry.resolveByName('wanx')).toBeInstanceOf(WanxProvider);
    expect(registry.resolveByName('llms-best')).toBeInstanceOf(LlmsBestProvider);
    expect(registry.resolveByName('agnes')).toBeInstanceOf(AgnesProvider);
    expect(registry.resolveByName('sensenova')).toBeInstanceOf(SensenovaProvider);
    expect(registry.resolveByName('minimax')).toBeInstanceOf(MiniMaxTtsProvider);
    expect(registry.has('minimax')).toBe(true);
    expect(registry.has('missing')).toBe(false);
    expect(registry.get('missing')).toBeUndefined();
    expect(registry.entries()).toHaveLength(6);
  });

  it('supports builtins in the constructor, selected names, and replace semantics', () => {
    const registry = new ProviderRegistry({ builtins: true, credentials: createCredentials() });
    expect(registry.names()).toHaveLength(6);

    const replacement = createMockProvider({ name: 'replacement' });
    registry.register('ark', replacement);
    registry.registerBuiltins(['ark']);
    expect(registry.resolveByName('ark')).toBe(replacement);
    registry.registerBuiltins(['ark'], { replace: true });
    expect(registry.resolveByName('ark')).toBeInstanceOf(ArkProvider);

    const selected = ProviderRegistry.withBuiltins({}, ['minimax', 'sensenova']);
    expect(selected.names()).toEqual(['minimax', 'sensenova']);
    expect(selected.options.credentials).toBeDefined();
  });

  it('rejects unknown built-in names and unregistered providers with typed errors', () => {
    const registry = new ProviderRegistry();
    expect(() => registry.registerBuiltins(['does-not-exist'])).toThrowError(/Unknown built-in provider/);
    try {
      registry.registerBuiltins(['does-not-exist']);
    } catch (error) {
      expect(error).toMatchObject({ code: ErrorCode.INVALID_INPUT, recoverability: 'terminal' });
    }
    try {
      registry.resolveByName('missing');
    } catch (error) {
      expect(error).toMatchObject({
        code: ErrorCode.PROVIDER_NOT_REGISTERED,
        recoverability: 'terminal',
        providerName: 'missing',
      });
    }
  });

  it('registers instances, plugins and forwards runtime context to plugin factories', () => {
    let seenCredentials = false;
    const plugin = defineProvider('custom', (context) => {
      seenCredentials = context.credentials.hasCredentials?.('ark') ?? false;
      return createMockProvider({ name: 'custom' });
    });
    const direct = createMockProvider({ name: 'direct' });
    const registry = new ProviderRegistry({
      credentials: createCredentials(),
      providers: { direct },
      plugins: [plugin],
      timeoutMs: 4321,
      retry: { maxRetries: 0 },
      sleep: async () => undefined,
    });
    expect(seenCredentials).toBe(true);
    expect(registry.resolveByName('custom')).toBeDefined();
    expect(registry.resolveByName('direct')).toBe(direct);
    expect(registry.options.timeoutMs).toBe(4321);
    expect(() => registry.register('   ', direct)).toThrow(TypeError);
    registry.register(' direct ', direct);
    expect(registry.has('direct')).toBe(true);
  });

  it('passes env/catalog/fetch/logger options into the registry context', () => {
    const env = { ARK_API_KEY: 'k' };
    const logger = { info: () => undefined };
    const registry = new ProviderRegistry({ env, logger, builtins: false });
    expect(registry.options.env).toBe(env);
    expect(registry.options.logger).toBe(logger);
    expect(registry.options.credentials.resolve('ark').apiKey).toBe('k');
  });
});
