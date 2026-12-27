import type { FetchLike, SleepFn } from './http';
import type {
  CredentialProvider,
  ModelTaskType,
  ProviderBindingConfig,
  ProviderBindingMatchContext,
  RetryConfig,
  VideoModelConfig,
  VideoResolutionOption,
} from './types';

export interface ProviderLogger {
  debug?(message: string): void;
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

/** Shared runtime options passed to every bundled provider. */
export interface ProviderRuntimeOptions {
  credentials: CredentialProvider;
  catalog?: ModelCatalog;
  fetch?: FetchLike;
  retry?: Partial<RetryConfig>;
  sleep?: SleepFn;
  /** Default request timeout; falls back to the catalog timeout, then 30 seconds. */
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  logger?: ProviderLogger;
}

/**
 * Read-only model catalog used by providers and the chain.
 *
 * Every method has a safe default when no catalog is supplied; implement this
 * interface (or use {@link JsonModelCatalog}) to describe logical models, bindings,
 * resolution pricing and provider-model mappings.
 */
export interface ModelCatalog {
  getDefaultTimeout(): number;
  getVideoResolutionOption(
    modelId: string,
    resolution?: string,
  ): VideoResolutionOption | undefined;
  getVideoResolutionOptions(modelId: string): VideoResolutionOption[];
  getVideoProviderModelId(modelId: string, resolution?: string): string | undefined;
  getVideoModelConfig(modelId: string): VideoModelConfig | undefined;
  getModelCost?(modelId: string): number | undefined;
  getModelProviderBindings(
    modelId: string,
    taskType?: ModelTaskType,
    resolution?: string,
    context?: ProviderBindingMatchContext,
  ): ProviderBindingConfig[];
  resolveProviderModelForBinding(
    binding: ProviderBindingConfig,
    resolution?: string,
  ): string;
}

/** Compatibility alias for hosts migrating from the earlier port name. */
export type ProviderModelConfigPort = ModelCatalog;
