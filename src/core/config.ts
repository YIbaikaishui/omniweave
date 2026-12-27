import type { ModelCatalog, ProviderLogger } from './contracts';
import { EnvCredentialProvider } from './credentials';
import type { CredentialProvider } from './types';
import type { FetchLike, SleepFn } from './http';
import { JsonModelCatalog, type ModelCatalogConfig } from './model-catalog';
import { ProviderChain, type ProviderChainProcessOptions, type ProviderChainProcessResult } from './provider-chain';
import {
  BUILTIN_PROVIDER_NAMES,
  ProviderRegistry,
  type BuiltinProviderName,
  type ProviderDefinition,
} from './registry';
import { runTask, type RunTaskOptions, type RunTaskResult } from './task-runner';
import type {
  AIProvider,
  CostCalculator,
  ProviderTask,
  ProviderTaskQueryResult,
  RetryConfig,
  UsageRecorder,
  VideoModelConfig,
} from './types';

export type CatalogInput = ModelCatalog | ModelCatalogConfig | VideoModelConfig[] | string;

export interface OmniweaveConfig {
  /** Layered credential resolver. Defaults to environment variables + built-in defaults. */
  credentials?: CredentialProvider;
  /** Model catalog object, JSON config, model array or file path. Omit for direct-provider mode. */
  catalog?: CatalogInput;
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  retry?: Partial<RetryConfig>;
  sleep?: SleepFn;
  timeoutMs?: number;
  logger?: ProviderLogger;
  /** Extra pre-built providers registered by name. */
  providers?: Record<string, AIProvider>;
  /** Provider plugins created with `defineProvider`. */
  plugins?: ProviderDefinition[];
  /**
   * Bundled providers to register. Defaults to all six. Pass `false` to register none,
   * or an explicit list such as `['ark', 'minimax']`.
   */
  builtins?: readonly BuiltinProviderName[] | false;
  usageRecorder?: UsageRecorder;
  costCalculator?: CostCalculator;
  defaultProvider?: string;
}

export interface ResolvedOmniweaveConfig extends Omit<OmniweaveConfig, 'catalog' | 'credentials' | 'builtins'> {
  credentials: CredentialProvider;
  catalog?: ModelCatalog;
  builtins: readonly BuiltinProviderName[] | false;
}

function isModelCatalog(value: unknown): value is ModelCatalog {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { getModelProviderBindings?: unknown }).getModelProviderBindings ===
      'function'
  );
}

/** Normalizes catalog input into a {@link ModelCatalog}. */
export function resolveCatalog(input?: CatalogInput): ModelCatalog | undefined {
  if (input === undefined) return undefined;
  if (isModelCatalog(input)) return input;
  return new JsonModelCatalog(input as ModelCatalogConfig | VideoModelConfig[] | string);
}

/**
 * Creates a ready-to-use configuration with sensible defaults:
 * environment credentials, no catalog (direct-provider mode) and all six bundled providers.
 */
export function defineConfig(config: OmniweaveConfig = {}): ResolvedOmniweaveConfig {
  const {
    catalog: catalogInput,
    credentials: _ignoredCredentials,
    builtins: builtinsInput,
    ...rest
  } = config;
  void _ignoredCredentials;
  const credentials = config.credentials ?? new EnvCredentialProvider({ env: config.env });
  const catalog = resolveCatalog(catalogInput);
  return {
    ...rest,
    credentials,
    ...(catalog !== undefined ? { catalog } : {}),
    builtins: builtinsInput ?? BUILTIN_PROVIDER_NAMES,
  };
}

export type ClientRunOptions = RunTaskOptions & {
  maxAttempts?: number;
  budgetPoints?: number;
};

export interface OmniweaveClient {
  readonly config: ResolvedOmniweaveConfig;
  readonly registry: ProviderRegistry;
  readonly chain: ProviderChain;
  process(
    task: ProviderTask,
    options?: ProviderChainProcessOptions,
  ): Promise<ProviderChainProcessResult>;
  queryStatus(providerTaskId: string, task?: ProviderTask): Promise<ProviderTaskQueryResult>;
  cancel(providerTaskId: string, task?: ProviderTask): Promise<boolean>;
  run(task: ProviderTask, options?: ClientRunOptions): Promise<RunTaskResult>;
}

/**
 * Assembles a registry, fallback chain and task runner from a configuration object.
 */
export function createClient(config: OmniweaveConfig | ResolvedOmniweaveConfig = {}): OmniweaveClient {
  const resolved: ResolvedOmniweaveConfig = defineConfig(config as OmniweaveConfig);

  const registry = new ProviderRegistry({
    credentials: resolved.credentials,
    ...(resolved.catalog !== undefined ? { catalog: resolved.catalog } : {}),
    ...(resolved.fetch !== undefined ? { fetch: resolved.fetch } : {}),
    ...(resolved.retry !== undefined ? { retry: resolved.retry } : {}),
    ...(resolved.sleep !== undefined ? { sleep: resolved.sleep } : {}),
    ...(resolved.timeoutMs !== undefined ? { timeoutMs: resolved.timeoutMs } : {}),
    ...(resolved.env !== undefined ? { env: resolved.env } : {}),
    ...(resolved.logger !== undefined ? { logger: resolved.logger } : {}),
    ...(resolved.providers !== undefined ? { providers: resolved.providers } : {}),
    ...(resolved.plugins !== undefined ? { plugins: resolved.plugins } : {}),
  });
  if (resolved.builtins !== false) {
    registry.registerBuiltins(resolved.builtins);
  }

  const chain = new ProviderChain({
    providers: registry,
    credentials: resolved.credentials,
    ...(resolved.catalog !== undefined ? { catalog: resolved.catalog } : {}),
    ...(resolved.usageRecorder !== undefined ? { usageRecorder: resolved.usageRecorder } : {}),
    ...(resolved.costCalculator !== undefined ? { costCalculator: resolved.costCalculator } : {}),
    ...(resolved.defaultProvider !== undefined ? { defaultProvider: resolved.defaultProvider } : {}),
  });

  const run = (task: ProviderTask, options: ClientRunOptions = {}): Promise<RunTaskResult> => {
    const { maxAttempts, budgetPoints, ...runnerOptions } = options;
    return runTask(
      {
        process: (currentTask, processOptions) =>
          chain.process(currentTask, {
            ...processOptions,
            ...(maxAttempts !== undefined ? { maxAttempts } : {}),
            ...(budgetPoints !== undefined ? { budgetPoints } : {}),
          }),
        queryStatus: (providerTaskId, currentTask) => chain.queryStatus(providerTaskId, currentTask),
        cancel: (providerTaskId, currentTask) => chain.cancel(providerTaskId, currentTask),
      },
      task,
      runnerOptions,
    );
  };

  return {
    config: resolved,
    registry,
    chain,
    process: (task, options) => chain.process(task, options),
    queryStatus: (providerTaskId, task) => chain.queryStatus(providerTaskId, task),
    cancel: (providerTaskId, task) => chain.cancel(providerTaskId, task),
    run,
  };
}
