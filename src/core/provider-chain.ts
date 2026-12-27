import type { ModelCatalog } from './contracts';
import type * as Types from './types';
import type { ProviderRegistry, ProviderResolver } from './registry';
import { toProviderErrorInfo } from './errors';
import { buildProviderTaskId, parseProviderTaskId } from '../utils/provider-task-id';
import { ErrorCode, ProviderError } from './errors';
import type {
  CostCalculator,
  CostInput,
  CredentialProvider,
  ModelTaskType,
  ProviderBindingConfig,
  ProviderBindingMatchContext,
  ProviderErrorInfo,
  ProviderFallbackOrigin,
  ProviderProcessOptions,
  ProviderTask,
  ProviderTaskAttempt,
  ProviderTaskQueryResult,
  TaskProcessResult,
  UsageRecorder,
  UsageStatus,
} from './types';

export interface ProviderChainProcessOptions {
  /** Maximum number of real provider calls for this task. Missing-credential skips do not count. */
  maxAttempts?: number;
  /** Maximum estimated cost for this task. Failed attempts do not consume budget. */
  budgetPoints?: number;
  signal?: AbortSignal;
}

export interface ProviderChainProcessResult extends TaskProcessResult {
  attempts: ProviderTaskAttempt[];
}

export type ProviderChainProviders =
  | ProviderRegistry
  | ProviderResolver
  | Record<string, Types.AIProvider>
  | Types.AIProvider
  | Types.AIProvider[];

export interface ProviderChainOptions {
  providers: ProviderChainProviders;
  credentials?: CredentialProvider;
  catalog?: ModelCatalog;
  usageRecorder?: UsageRecorder;
  costCalculator?: CostCalculator;
  /**
   * Provider used when no catalog is supplied (direct mode). If omitted and the
   * provider collection contains exactly one provider, that provider is used.
   */
  defaultProvider?: string;
}

/**
 * Default cost estimator: multiplies the unit price by `n`, then by
 * `ceil(duration / 5)` when duration is greater than 5 seconds.
 */
export function defaultCostCalculator({ unitPrice, n, duration }: CostInput): number {
  let cost = unitPrice;
  if (n > 1) cost *= n;
  if (duration && duration > 5) cost *= Math.ceil(duration / 5);
  return cost;
}

function isProviderResolver(value: unknown): value is ProviderResolver {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { resolveByName?: unknown }).resolveByName === 'function'
  );
}

function isProvider(value: unknown): value is Types.AIProvider {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { process?: unknown }).process === 'function'
  );
}

/**
 * Framework-agnostic fallback chain.
 *
 * For each logical model, enabled bindings from the catalog are tried in priority
 * order. Recoverable failures move to the next binding; terminal failures stop.
 * When no catalog is provided, the chain runs in direct mode against
 * `defaultProvider` (or the only registered provider).
 */
export class ProviderChain {
  private readonly resolveProvider: (name: string) => Types.AIProvider;
  private readonly providerNames: string[];
  private readonly credentials?: CredentialProvider;
  private readonly catalog?: ModelCatalog;
  private readonly usageRecorder?: UsageRecorder;
  private readonly costCalculator: CostCalculator;
  private readonly defaultProvider?: string;

  constructor(options: ProviderChainOptions) {
    this.credentials = options.credentials;
    this.catalog = options.catalog;
    this.usageRecorder = options.usageRecorder;
    this.costCalculator = options.costCalculator ?? defaultCostCalculator;
    this.defaultProvider = options.defaultProvider;

    const providers = options.providers;
    if (isProviderResolver(providers)) {
      this.resolveProvider = (name) => providers.resolveByName(name);
      this.providerNames =
        'names' in providers && typeof providers.names === 'function' ? providers.names() : [];
    } else if (Array.isArray(providers)) {
      const map = new Map<string, Types.AIProvider>();
      providers.forEach((provider, index) => {
        const name = `provider-${index + 1}`;
        map.set(name, provider);
      });
      this.resolveProvider = (name) => this.lookup(map, name);
      this.providerNames = [...map.keys()];
    } else if (isProvider(providers)) {
      this.resolveProvider = () => providers;
      this.providerNames = ['default'];
    } else {
      const map = new Map<string, Types.AIProvider>(Object.entries(providers));
      this.resolveProvider = (name) => this.lookup(map, name);
      this.providerNames = [...map.keys()];
    }
  }

  private lookup(map: Map<string, Types.AIProvider>, name: string): Types.AIProvider {
    const provider = map.get(name);
    if (!provider) {
      throw new ProviderError(
        ErrorCode.PROVIDER_NOT_REGISTERED,
        `Provider "${name}" is not registered`,
        { recoverability: 'recoverable', providerName: name },
      );
    }
    return provider;
  }

  async process(
    task: ProviderTask,
    chainOptions: ProviderChainProcessOptions = {},
  ): Promise<ProviderChainProcessResult> {
    const attempts: ProviderTaskAttempt[] = [];
    const candidateModels = this.getCandidateModels(task);
    let lastError: ProviderErrorInfo | undefined;

    const requestedMaxAttempts = chainOptions.maxAttempts;
    const maxAttempts =
      requestedMaxAttempts === undefined ||
      Number.isNaN(requestedMaxAttempts) ||
      requestedMaxAttempts === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.floor(requestedMaxAttempts);
    if (requestedMaxAttempts !== undefined && maxAttempts <= 0) {
      return {
        error: {
          code: ErrorCode.RETRY_LIMIT_EXCEEDED,
          message: `Provider attempt limit reached (${Math.max(0, maxAttempts)}); stopping retries`,
          recoverability: 'terminal',
        },
        attempts: [],
      };
    }
    const budgetPoints = chainOptions.budgetPoints;
    let attemptedCount = 0;
    let estimatedSpent = 0;
    let fallbackFrom: ProviderFallbackOrigin | null = null;

    for (const logicalModel of candidateModels) {
      const bindings = this.resolveBindings(logicalModel, task);
      for (const binding of bindings) {
        const providerModel = this.resolveProviderModel(binding, task);
        const options: ProviderProcessOptions = {
          providerName: binding.providerName,
          providerModel,
          ...(chainOptions.signal !== undefined ? { signal: chainOptions.signal } : {}),
        };
        const tier = attempts.length + 1;

        if (this.credentials && !this.hasCredentials(binding.providerName)) {
          const error: ProviderErrorInfo = {
            code: ErrorCode.PROVIDER_CREDENTIAL_MISSING,
            message: `No API key configured for provider "${binding.providerName}"; skipping this binding`,
            recoverability: 'recoverable',
            providerName: binding.providerName,
            providerModel,
          };
          attempts.push({
            logicalModel,
            providerName: binding.providerName,
            providerModel,
            status: 'failed',
            code: error.code,
            message: error.message,
            providerTaskId: null,
            recoverability: error.recoverability,
            tier,
            fallbackFrom,
          });
          fallbackFrom = {
            providerName: binding.providerName,
            providerModel,
            code: error.code,
            reason: error.message,
          };
          lastError = error;
          continue;
        }

        // Guard 1: limit real provider calls. Missing-credential skips do not count.
        if (attemptedCount >= maxAttempts) {
          return {
            error: {
              code: ErrorCode.RETRY_LIMIT_EXCEEDED,
              message: `Provider attempt limit reached (${maxAttempts}); stopping retries`,
              recoverability: 'terminal',
            },
            attempts,
          };
        }

        // Guard 2: stop before starting an attempt that would exceed the task budget.
        const attemptCost = this.estimateAttemptCost(logicalModel, task);
        if (budgetPoints !== undefined && estimatedSpent + attemptCost > budgetPoints) {
          return {
            error: {
              code: ErrorCode.TASK_BUDGET_EXCEEDED,
              message: `Task budget of ${budgetPoints} exceeded: next attempt is estimated at ${attemptCost} (already spent ${estimatedSpent}); stopping retries`,
              recoverability: 'terminal',
            },
            attempts,
          };
        }
        attemptedCount += 1;

        const result = await this.invokeProvider(binding, logicalModel, task, options);

        if (result.error) {
          const error: ProviderErrorInfo = {
            ...result.error,
            recoverability: result.error.recoverability ?? 'terminal',
            providerName: result.error.providerName ?? binding.providerName,
            providerModel: result.error.providerModel ?? providerModel,
          };
          attempts.push({
            logicalModel,
            providerName: binding.providerName,
            providerModel,
            status: 'failed',
            code: error.code,
            message: error.message,
            providerTaskId: error.providerTaskId ?? null,
            recoverability: error.recoverability,
            tier,
            fallbackFrom,
          });
          fallbackFrom = {
            providerName: binding.providerName,
            providerModel,
            code: error.code,
            reason: error.message,
          };
          lastError = error;

          if (error.recoverability !== 'recoverable') {
            this.recordUsage(task, logicalModel, binding.providerName, providerModel, 'failed');
            return { error, attempts };
          }
          // Failed attempts produce no billable output and do not consume budget.
          continue;
        }
        estimatedSpent += attemptCost;

        if (result.providerTaskId) {
          const providerTaskId = buildProviderTaskId(binding.providerName, result.providerTaskId);
          attempts.push({
            logicalModel,
            providerName: binding.providerName,
            providerModel,
            status: 'accepted',
            providerTaskId,
            tier,
            fallbackFrom,
          });
          this.recordUsage(task, logicalModel, binding.providerName, providerModel, 'accepted');
          return { ...result, providerTaskId, attempts };
        }

        attempts.push({
          logicalModel,
          providerName: binding.providerName,
          providerModel,
          status: 'succeeded',
          tier,
          fallbackFrom,
        });
        this.recordUsage(task, logicalModel, binding.providerName, providerModel, 'succeeded');
        return {
          ...result,
          output: this.attachProviderMetadata(result.output, binding.providerName, null),
          attempts,
        };
      }
    }

    if (lastError && attempts.length > 1) {
      const failedAttempts = attempts.filter((attempt) => attempt.status === 'failed');
      return {
        error: {
          code: ErrorCode.FAILED_REASON,
          message:
            `All ${attempts.length} provider tiers failed: ` +
            failedAttempts
              .map(
                (attempt) =>
                  `tier ${attempt.tier ?? '?'} ${attempt.providerName}(${attempt.code ?? 'UNKNOWN'})`,
              )
              .join(' -> '),
          recoverability: lastError.recoverability ?? 'terminal',
          details: {
            cause: {
              code: lastError.code,
              message: lastError.message,
              providerName: lastError.providerName ?? null,
              providerModel: lastError.providerModel ?? null,
            },
            attempts,
          },
        },
        attempts,
      };
    }

    return {
      error: lastError ?? {
        code: ErrorCode.NO_AVAILABLE_PROVIDER,
        message: `No provider is available for model "${task.model}"`,
        recoverability: 'terminal',
      },
      attempts,
    };
  }

  /**
   * Resolves and polls a provider task id returned by {@link process}.
   * Prefixed ids (`provider:remoteId`) are unpacked automatically.
   */
  async queryStatus(
    providerTaskId: string,
    task?: ProviderTask,
  ): Promise<ProviderTaskQueryResult> {
    const parsed = parseProviderTaskId(providerTaskId);
    if (!parsed) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        `Invalid provider task id "${providerTaskId}"; expected "provider:taskId"`,
        { recoverability: 'terminal' },
      );
    }
    const provider = this.resolveProvider(parsed.providerName);
    if (!provider.queryStatus) {
      throw new ProviderError(
        ErrorCode.UNSUPPORTED_OPERATION,
        `Provider "${parsed.providerName}" does not support queryStatus`,
        { recoverability: 'terminal', providerName: parsed.providerName },
      );
    }
    return provider.queryStatus(parsed.taskId, task);
  }

  /** Best-effort cancellation of a provider task id returned by {@link process}. */
  async cancel(providerTaskId: string, task?: ProviderTask): Promise<boolean> {
    const parsed = parseProviderTaskId(providerTaskId);
    if (!parsed) return false;
    try {
      const provider = this.resolveProvider(parsed.providerName);
      if (!provider.cancel) return false;
      return await provider.cancel(parsed.taskId, task);
    } catch {
      return false;
    }
  }

  private hasCredentials(providerName: string): boolean {
    if (!this.credentials) return true;
    try {
      if (typeof this.credentials.hasCredentials === 'function') {
        return this.credentials.hasCredentials(providerName);
      }
      return Boolean(this.credentials.resolve(providerName).apiKey);
    } catch {
      return false;
    }
  }

  private resolveBindings(logicalModel: string, task: ProviderTask): ProviderBindingConfig[] {
    if (!this.catalog) {
      const providerName = this.resolveDirectProviderName();
      if (!providerName) return [];
      return [
        {
          providerName,
          providerModel: task.model,
          taskTypes: [task.type as ModelTaskType],
          priority: 1,
          enabled: true,
        },
      ];
    }

    return this.catalog.getModelProviderBindings(
      logicalModel,
      task.type as ModelTaskType,
      task.input.resolution,
      this.buildBindingContext(task),
    );
  }

  private resolveDirectProviderName(): string | undefined {
    if (this.defaultProvider) return this.defaultProvider;
    if (this.providerNames.length === 1) return this.providerNames[0];
    return undefined;
  }

  private resolveProviderModel(binding: ProviderBindingConfig, task: ProviderTask): string {
    if (this.catalog) {
      return this.catalog.resolveProviderModelForBinding(binding, task.input.resolution);
    }
    return binding.providerModel;
  }

  private async invokeProvider(
    binding: ProviderBindingConfig,
    logicalModel: string,
    task: ProviderTask,
    options: ProviderProcessOptions,
  ): Promise<TaskProcessResult> {
    let resolved: Types.AIProvider;
    try {
      resolved = this.resolveProvider(binding.providerName);
    } catch (error) {
      const info = toProviderErrorInfo(error, {
        providerName: binding.providerName,
        providerModel: options.providerModel,
        fallbackCode: ErrorCode.PROVIDER_NOT_REGISTERED,
      });
      // A binding that names an unregistered provider should not abort the chain;
      // record the failure and let the next binding run.
      return {
        error: { ...info, recoverability: 'recoverable' },
      };
    }
    try {
      return await resolved.process({ ...task, model: logicalModel }, options);
    } catch (error) {
      return {
        error: toProviderErrorInfo(error, {
          providerName: binding.providerName,
          providerModel: options.providerModel,
          fallbackCode: ErrorCode.PROVIDER_ERROR,
        }),
      };
    }
  }

  private getCandidateModels(task: ProviderTask): string[] {
    return [task.model];
  }

  private recordUsage(
    task: ProviderTask,
    logicalModel: string,
    providerName: string,
    providerModel: string,
    status: UsageStatus,
  ): void {
    if (!this.usageRecorder) return;
    try {
      const resolution = task.input.resolution ?? null;
      const unitPrice = this.resolveUnitPrice(logicalModel, resolution);
      const n = task.input.n && task.input.n > 0 ? task.input.n : 1;
      const duration = task.input.duration ?? null;
      const estimatedCost = this.costCalculator({
        unitPrice,
        n,
        duration,
        taskType: task.type,
      });
      this.usageRecorder.record({
        taskId: task.id ?? null,
        model: logicalModel,
        provider: providerName,
        providerModel,
        taskType: task.type,
        resolution,
        duration,
        n,
        unitPrice,
        estimatedCost,
        estimated: true,
        status,
        ...(task.meta !== undefined ? { meta: { ...task.meta } } : {}),
      });
    } catch {
      // Usage accounting must never break generation.
    }
  }

  private resolveUnitPrice(logicalModel: string, resolution: string | null): number {
    if (!this.catalog) return 0;
    try {
      const optionPrice = resolution
        ? this.catalog.getVideoResolutionOption(logicalModel, resolution)?.cost
        : undefined;
      if (optionPrice !== undefined) return optionPrice;
      const modelCost = this.catalog.getVideoModelConfig(logicalModel)?.cost;
      if (modelCost !== undefined) return modelCost;
      return this.catalog.getModelCost?.(logicalModel) ?? 0;
    } catch {
      return 0;
    }
  }

  private estimateAttemptCost(logicalModel: string, task: ProviderTask): number {
    const unitPrice = this.resolveUnitPrice(logicalModel, task.input.resolution ?? null);
    const n = task.input.n && task.input.n > 0 ? task.input.n : 1;
    return this.costCalculator({
      unitPrice,
      n,
      duration: task.input.duration ?? null,
      taskType: task.type,
    });
  }

  private attachProviderMetadata(
    output: Types.ProviderTaskOutput | undefined,
    providerName: string,
    providerTaskId: string | null,
  ): Types.ProviderTaskOutput | undefined {
    if (!output?.video) return output;
    return {
      ...output,
      video: {
        ...output.video,
        providerName,
        providerTaskId,
      },
    };
  }

  private buildBindingContext(task: ProviderTask): ProviderBindingMatchContext {
    const referenceImageCount = Array.isArray(task.input.imageUrls)
      ? task.input.imageUrls.filter(
          (url) => typeof url === 'string' && url.trim().length > 0,
        ).length
      : 0;
    const llmsBestOptions = task.input.providerOptions?.llmsBest;

    return {
      hasPrimaryImage:
        typeof task.input.imageUrl === 'string' && task.input.imageUrl.trim().length > 0,
      hasLastFrameImage:
        typeof task.input.lastFrameUrl === 'string' && task.input.lastFrameUrl.trim().length > 0,
      referenceImageCount,
      hasReferenceVideo:
        typeof task.input.videoUrl === 'string' && task.input.videoUrl.trim().length > 0,
      hasReferenceAudio: Boolean(
        (typeof task.input.audioUrl === 'string' && task.input.audioUrl.trim().length > 0) ||
          (typeof llmsBestOptions?.audioId === 'string' &&
            llmsBestOptions.audioId.trim().length > 0) ||
          (typeof llmsBestOptions?.voiceEngineId === 'string' &&
            llmsBestOptions.voiceEngineId.trim().length > 0),
      ),
      hasSourceVideo:
        typeof task.input.sourceVideoUrl === 'string' &&
        task.input.sourceVideoUrl.trim().length > 0,
    };
  }
}
