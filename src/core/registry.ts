import type { ProviderRuntimeOptions } from './contracts';
import { EnvCredentialProvider } from './credentials';
import { ErrorCode, ProviderError } from './errors';
import type { AIProvider } from './types';
import { AgnesProvider } from '../providers/agnes';
import { ArkProvider } from '../providers/ark';
import { LlmsBestProvider } from '../providers/llms-best';
import { MiniMaxTtsProvider } from '../providers/minimax-tts';
import { SensenovaProvider } from '../providers/sensenova';
import { WanxProvider } from '../providers/wanx';

export const BUILTIN_PROVIDER_NAMES = [
  'ark',
  'wanx',
  'llms-best',
  'agnes',
  'sensenova',
  'minimax',
] as const;

export type BuiltinProviderName = (typeof BUILTIN_PROVIDER_NAMES)[number];

export type ProviderFactory = (context: ProviderRuntimeOptions) => AIProvider;

export interface ProviderDefinition {
  name: string;
  create: ProviderFactory;
}

/**
 * Declares a provider plugin for {@link ProviderRegistry.registerPlugin}.
 *
 * @example
 * const myProvider = defineProvider('my-provider', () => ({
 *   async process(task) { return { output: { images: [{ url: 'https://...' }] } }; },
 * }));
 */
export function defineProvider(definition: ProviderDefinition): ProviderDefinition;
export function defineProvider(name: string, create: ProviderFactory): ProviderDefinition;
export function defineProvider(
  nameOrDefinition: string | ProviderDefinition,
  create?: ProviderFactory,
): ProviderDefinition {
  if (typeof nameOrDefinition === 'string') {
    if (typeof create !== 'function') {
      throw new TypeError('defineProvider(name, create) requires a factory function');
    }
    return validateDefinition({ name: nameOrDefinition, create });
  }
  return validateDefinition(nameOrDefinition);
}

function validateDefinition(definition: ProviderDefinition): ProviderDefinition {
  if (!definition.name || !definition.name.trim()) {
    throw new TypeError('A provider definition requires a non-empty name');
  }
  if (typeof definition.create !== 'function') {
    throw new TypeError(`Provider "${definition.name}" requires a create() factory`);
  }
  return { ...definition, name: definition.name.trim() };
}

function createBuiltin(name: string, context: ProviderRuntimeOptions): AIProvider {
  switch (name) {
    case 'ark':
      return new ArkProvider(context);
    case 'wanx':
      return new WanxProvider(context);
    case 'llms-best':
      return new LlmsBestProvider(context);
    case 'agnes':
      return new AgnesProvider(context);
    case 'sensenova':
      return new SensenovaProvider(context);
    case 'minimax':
      return new MiniMaxTtsProvider(context);
    default:
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        `Unknown built-in provider "${name}". Available: ${BUILTIN_PROVIDER_NAMES.join(', ')}`,
        { recoverability: 'terminal' },
      );
  }
}

export interface ProviderRegistryOptions {
  credentials?: ProviderRuntimeOptions['credentials'];
  catalog?: ProviderRuntimeOptions['catalog'];
  fetch?: ProviderRuntimeOptions['fetch'];
  retry?: ProviderRuntimeOptions['retry'];
  sleep?: ProviderRuntimeOptions['sleep'];
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  logger?: ProviderRuntimeOptions['logger'];
  /** Pre-built provider instances keyed by name. */
  providers?: Record<string, AIProvider>;
  /** Provider plugins created with {@link defineProvider}. */
  plugins?: ProviderDefinition[];
  /** When true, registers all six bundled providers immediately. */
  builtins?: boolean;
}

/** Resolves provider names to instances. ProviderChain accepts any object with this shape. */
export interface ProviderResolver {
  resolveByName(name: string): AIProvider;
}

/**
 * Registry of AI providers with optional bundled adapters and third-party plugins.
 */
export class ProviderRegistry implements ProviderResolver {
  private readonly providers = new Map<string, AIProvider>();
  private readonly context: ProviderRuntimeOptions;

  constructor(options: ProviderRegistryOptions = {}) {
    const context: ProviderRuntimeOptions = {
      credentials: options.credentials ?? new EnvCredentialProvider({ env: options.env }),
    };
    if (options.catalog !== undefined) context.catalog = options.catalog;
    if (options.fetch !== undefined) context.fetch = options.fetch;
    if (options.retry !== undefined) context.retry = options.retry;
    if (options.sleep !== undefined) context.sleep = options.sleep;
    if (options.timeoutMs !== undefined) context.timeoutMs = options.timeoutMs;
    if (options.env !== undefined) context.env = options.env;
    if (options.logger !== undefined) context.logger = options.logger;
    this.context = context;

    if (options.providers) {
      for (const [name, provider] of Object.entries(options.providers)) {
        this.register(name, provider);
      }
    }
    if (options.plugins) {
      for (const plugin of options.plugins) {
        this.registerPlugin(plugin);
      }
    }
    if (options.builtins) {
      this.registerBuiltins();
    }
  }

  /** Creates a registry with all six bundled providers registered. */
  static withBuiltins(
    options: ProviderRegistryOptions = {},
    names: readonly string[] = BUILTIN_PROVIDER_NAMES,
  ): ProviderRegistry {
    const registry = new ProviderRegistry(options);
    registry.registerBuiltins(names);
    return registry;
  }

  get options(): ProviderRuntimeOptions {
    return this.context;
  }

  register(name: string, provider: AIProvider): this {
    const normalized = name.trim();
    if (!normalized) {
      throw new TypeError('Provider name must not be empty');
    }
    this.providers.set(normalized, provider);
    return this;
  }

  registerPlugin(definition: ProviderDefinition): this {
    const validated = validateDefinition(definition);
    this.providers.set(validated.name, validated.create(this.context));
    return this;
  }

  /** Registers bundled adapters. Existing names are kept unless `replace` is true. */
  registerBuiltins(
    names: readonly string[] = BUILTIN_PROVIDER_NAMES,
    options: { replace?: boolean } = {},
  ): this {
    for (const name of names) {
      if (!options.replace && this.providers.has(name)) continue;
      this.providers.set(name, createBuiltin(name, this.context));
    }
    return this;
  }

  has(name: string): boolean {
    return this.providers.has(name);
  }

  get(name: string): AIProvider | undefined {
    return this.providers.get(name);
  }

  names(): string[] {
    return [...this.providers.keys()];
  }

  entries(): Array<[string, AIProvider]> {
    return [...this.providers.entries()];
  }

  resolveByName(name: string): AIProvider {
    const provider = this.providers.get(name);
    if (!provider) {
      throw new ProviderError(
        ErrorCode.PROVIDER_NOT_REGISTERED,
        `Provider "${name}" is not registered`,
        { recoverability: 'terminal', providerName: name },
      );
    }
    return provider;
  }
}
