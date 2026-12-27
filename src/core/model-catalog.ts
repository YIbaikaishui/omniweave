import { readFileSync } from 'node:fs';
import type { ModelCatalog } from './contracts';
import { ErrorCode, ProviderError } from './errors';
import type {
  ModelTaskType,
  ProviderBindingConfig,
  ProviderBindingMatchContext,
  ProviderBindingRouteMode,
  VideoModelConfig,
  VideoModelVariantConfig,
  VideoResolutionOption,
} from './types';

export interface ModelCatalogConfig {
  defaultTimeoutMs?: number;
  /** Alias for `defaultTimeoutMs`. */
  defaultTimeout?: number;
  models?: VideoModelConfig[];
}

export interface JsonModelCatalogOptions {
  defaultTimeoutMs?: number;
}

export const DEFAULT_CATALOG_TIMEOUT_MS = 30_000;

/** Normalizes resolution tiers such as `720P`, `2K` and `1080p` for comparisons. */
export function normalizeResolutionTier(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized ? normalized : undefined;
}

/**
 * Resolves the route mode a binding must declare for the current task input.
 * First/last-frame mode takes precedence over reference mode, which takes
 * precedence over single first-frame mode.
 */
export function resolveBindingRouteMode(
  taskType?: ModelTaskType,
  context?: ProviderBindingMatchContext,
): ProviderBindingRouteMode | null {
  if (!taskType) return null;
  if (taskType === 'VIDEO_GENERATION') return 'text-to-video';
  if (taskType === 'VIDEO_TO_VIDEO') {
    return context?.hasSourceVideo ? 'video-edit' : null;
  }
  if (taskType !== 'IMAGE_TO_VIDEO') return null;

  const referenceImageCount = context?.referenceImageCount ?? 0;
  const hasReferenceSignals =
    referenceImageCount > 0 ||
    Boolean(context?.hasReferenceVideo) ||
    Boolean(context?.hasReferenceAudio);

  if (context?.hasLastFrameImage && context?.hasPrimaryImage) {
    return 'first-last-frame-image-to-video';
  }
  if (hasReferenceSignals) return 'reference-to-video';
  if (context?.hasPrimaryImage) return 'first-frame-image-to-video';
  return null;
}

function matchesTaskType(binding: ProviderBindingConfig, taskType?: ModelTaskType): boolean {
  if (!taskType) return true;
  return Array.isArray(binding.taskTypes) && binding.taskTypes.includes(taskType);
}

function matchesResolution(binding: ProviderBindingConfig, resolution?: string): boolean {
  if (!binding.supportedResolutions?.length) return true;
  const normalized = normalizeResolutionTier(resolution);
  if (!normalized) return true;
  return binding.supportedResolutions.some(
    (supported) => normalizeResolutionTier(supported) === normalized,
  );
}

function matchesRouteMode(
  binding: ProviderBindingConfig,
  taskType?: ModelTaskType,
  context?: ProviderBindingMatchContext,
): boolean {
  if (!binding.routeMode) return true;
  const resolved = resolveBindingRouteMode(taskType, context);
  if (!resolved) return false;
  return binding.routeMode === resolved;
}

function matchesReferenceSupport(
  binding: ProviderBindingConfig,
  context?: ProviderBindingMatchContext,
): boolean {
  if (binding.supportsReferenceVideo === false && context?.hasReferenceVideo) return false;
  if (binding.supportsReferenceAudio === false && context?.hasReferenceAudio) return false;
  return true;
}

function normalizeBindings(
  providerChain: ProviderBindingConfig[] | undefined,
  defaults?: Pick<VideoModelVariantConfig, 'routeMode' | 'taskTypes'>,
): ProviderBindingConfig[] | undefined {
  if (!providerChain?.length) return undefined;
  return providerChain.map((binding) => ({
    ...binding,
    taskTypes: binding.taskTypes?.length ? binding.taskTypes : defaults?.taskTypes ?? [],
    ...(binding.routeMode ?? defaults?.routeMode
      ? { routeMode: binding.routeMode ?? defaults?.routeMode }
      : {}),
  }));
}

function mergeModels(config: ModelCatalogConfig): VideoModelConfig[] {
  const rawModels = config.models ?? [];
  const resolved: VideoModelConfig[] = [];
  for (const raw of rawModels) {
    const normalizedVariants = (raw.variants ?? []).map((variant) => ({
      ...variant,
      cost: variant.cost ?? raw.cost,
      providerChain: normalizeBindings(variant.providerChain, variant),
    }));
    const parentChain =
      normalizeBindings(raw.providerChain) ??
      normalizedVariants.flatMap((variant) => variant.providerChain ?? []);
    const parent: VideoModelConfig = {
      ...raw,
      providerChain: parentChain,
    };
    resolved.push(parent);
    for (const variant of normalizedVariants) {
      resolved.push({
        ...parent,
        id: variant.id,
        ...(variant.name !== undefined ? { name: variant.name } : {}),
        ...(variant.cost !== undefined ? { cost: variant.cost } : {}),
        ...(variant.type !== undefined ? { type: variant.type } : {}),
        providerChain: variant.providerChain ?? [],
        ...(variant.resolutions !== undefined ? { resolutions: variant.resolutions } : {}),
        ...(variant.resolution_options !== undefined
          ? { resolution_options: variant.resolution_options }
          : {}),
        variants: undefined,
      });
    }
  }
  return resolved;
}

/**
 * JSON/object-backed {@link ModelCatalog}.
 *
 * Accepts a config object, an array of model definitions, or a path to a JSON file.
 * Missing fields are tolerated: models without a provider chain simply produce no
 * bindings and the chain falls back to direct-provider mode when no catalog is set.
 */
export class JsonModelCatalog implements ModelCatalog {
  private readonly models = new Map<string, VideoModelConfig>();
  private readonly timeoutMs: number;

  constructor(
    input: ModelCatalogConfig | VideoModelConfig[] | string = {},
    options: JsonModelCatalogOptions = {},
  ) {
    let config: ModelCatalogConfig;
    if (typeof input === 'string') {
      const parsed = parseCatalogFile(input);
      config = parsed;
    } else if (Array.isArray(input)) {
      config = { models: input };
    } else {
      config = input;
    }

    for (const model of mergeModels(config)) {
      this.models.set(model.id, model);
    }

    const configuredTimeout =
      options.defaultTimeoutMs ?? config.defaultTimeoutMs ?? config.defaultTimeout;
    this.timeoutMs =
      configuredTimeout !== undefined && Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? configuredTimeout
        : DEFAULT_CATALOG_TIMEOUT_MS;
  }

  /** Loads a catalog from a JSON file. */
  static fromFile(path: string, options: JsonModelCatalogOptions = {}): JsonModelCatalog {
    return new JsonModelCatalog(path, options);
  }

  getDefaultTimeout(): number {
    return this.timeoutMs;
  }

  getVideoModelConfig(modelId: string): VideoModelConfig | undefined {
    return this.models.get(modelId.trim());
  }

  getVideoResolutionOptions(modelId: string): VideoResolutionOption[] {
    return this.models.get(modelId.trim())?.resolution_options ?? [];
  }

  getVideoResolutionOption(
    modelId: string,
    resolution?: string,
  ): VideoResolutionOption | undefined {
    const normalized = normalizeResolutionTier(resolution);
    if (!normalized) return undefined;
    return this.getVideoResolutionOptions(modelId).find(
      (option) => normalizeResolutionTier(option.value) === normalized,
    );
  }

  getVideoProviderModelId(modelId: string, resolution?: string): string | undefined {
    const model = this.models.get(modelId.trim());
    if (!model) return undefined;
    return this.getVideoResolutionOption(modelId, resolution)?.provider_model ?? model.id;
  }

  getModelCost(modelId: string): number | undefined {
    return this.models.get(modelId.trim())?.cost;
  }

  resolveProviderModelForBinding(
    binding: ProviderBindingConfig,
    resolution?: string,
  ): string {
    const normalized = normalizeResolutionTier(resolution);
    if (!normalized || !binding.resolutionProviderModels) {
      return binding.providerModel;
    }
    const direct = binding.resolutionProviderModels[normalized];
    if (direct !== undefined) return direct;
    for (const [tier, providerModel] of Object.entries(binding.resolutionProviderModels)) {
      if (normalizeResolutionTier(tier) === normalized && providerModel) {
        return providerModel;
      }
    }
    return binding.providerModel;
  }

  getModelProviderBindings(
    modelId: string,
    taskType?: ModelTaskType,
    resolution?: string,
    context?: ProviderBindingMatchContext,
  ): ProviderBindingConfig[] {
    const model = this.models.get(modelId.trim());
    if (!model) return [];
    return (model.providerChain ?? [])
      .filter(
        (binding) =>
          binding.enabled &&
          matchesTaskType(binding, taskType) &&
          matchesResolution(binding, resolution) &&
          matchesRouteMode(binding, taskType, context) &&
          matchesReferenceSupport(binding, context),
      )
      .sort((left, right) => left.priority - right.priority);
  }
}

function parseCatalogFile(path: string): ModelCatalogConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ProviderError(
      ErrorCode.INVALID_INPUT,
      `Unable to read model catalog file "${path}": ${error instanceof Error ? error.message : String(error)}`,
      { recoverability: 'terminal', cause: error },
    );
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('catalog root must be a JSON object');
    }
    return parsed as ModelCatalogConfig;
  } catch (error) {
    throw new ProviderError(
      ErrorCode.INVALID_INPUT,
      `Invalid model catalog JSON in "${path}": ${error instanceof Error ? error.message : String(error)}`,
      { recoverability: 'terminal', cause: error },
    );
  }
}
