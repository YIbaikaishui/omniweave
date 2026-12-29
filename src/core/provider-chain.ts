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

/**
 * Cross-task per-provider cooldown (off by default).
 *
 * After `failureThreshold` consecutive recoverable `process()` failures the
 * provider is skipped for an exponentially growing window, so later tasks go
 * straight to the backup tier. State is in-memory and per `ProviderChain`
 * instance: it is not shared across worker threads or processes.
 */
export interface ProviderCooldownOptions {
  /** Consecutive recoverable failures before the provider is cooled down (default 3). */
  failureThreshold?: number;
  /** First cooldown window in milliseconds (default 30 000). */
  baseMs?: number;
  /** Upper bound for the exponential cooldown window (default 600 000). */
  maxMs?: number;
  /** Multiplier applied to the window for each failure past the threshold (default 2). */
  factor?: number;
  /** Injectable clock, primarily for tests (default `Date.now`). */
  now?: () => number;
}

/** Options for {@link ProviderChain.failover}: continue a task after a remote FAILED. */
export interface ProviderFailoverOptions {
  /**
   * Attempts already recorded for this task (normally `result.attempts` from
   * `process()`); used to skip the failed tier and to keep the ledger and
   * budget continuous.
   *
   * When omitted, the failed binding is located by provider name. That is only
   * accepted when the name appears exactly once in the resolved chain: with
   * duplicate bindings (same provider, several models/routes) the chain returns
   * `INVALID_INPUT` instead of guessing which tier to resume from or silently
   * restarting with a fresh budget.
   */
  priorAttempts?: ProviderTaskAttempt[];
  /** Error returned by `queryStatus()` for the failed task; preserved if no tier remains. */
  failure?: ProviderErrorInfo;
  /** Total real provider calls allowed for the whole task. */
  maxAttempts?: number;
  /** Total estimated budget for the whole task. */
  budgetPoints?: number;
  signal?: AbortSignal;
}

interface ResolvedCooldown {
  failureThreshold: number;
  baseMs: number;
  maxMs: number;
  factor: number;
  now: () => number;
}

interface CooldownEntry {
  failures: number;
  until: number;
}

interface ChainResume {
  priorAttempts: ProviderTaskAttempt[];
  /** Number of leading bindings already visited for this task. */
  skipBindings: number;
  /** Real provider calls already made for this task (budget/attempt guardrail). */
  attemptedCount: number;
  /** Estimated cost already spent on accepted/succeeded tiers. */
  estimatedSpent: number;
  /** Origin of the failed tier that triggered the failover. */
  fallbackFrom: ProviderFallbackOrigin | null;
}

type LocateResult =
  | { kind: 'located'; skipBindings: number; fromLedger: boolean }
  | { kind: 'missing' }
  | { kind: 'ambiguous'; matchingBindings: number };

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
  /**
   * Cross-task per-provider cooldown. Omit to disable (default). Cooldown state is
   * in-memory and per chain instance; it does not span processes or hosts.
   */
  cooldown?: ProviderCooldownOptions;
}

export const DEFAULT_COOLDOWN_FAILURE_THRESHOLD = 3;
export const DEFAULT_COOLDOWN_BASE_MS = 30_000;
export const DEFAULT_COOLDOWN_MAX_MS = 10 * 60_000;
export const DEFAULT_COOLDOWN_FACTOR = 2;

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveCooldownOptions(options: ProviderCooldownOptions): ResolvedCooldown {
  const failureThreshold = Math.max(
    1,
    Math.floor(positiveOr(options.failureThreshold, DEFAULT_COOLDOWN_FAILURE_THRESHOLD)),
  );
  const baseMs = positiveOr(options.baseMs, DEFAULT_COOLDOWN_BASE_MS);
  return {
    failureThreshold,
    baseMs,
    maxMs: Math.max(baseMs, positiveOr(options.maxMs, DEFAULT_COOLDOWN_MAX_MS)),
    factor: Math.max(1, positiveOr(options.factor, DEFAULT_COOLDOWN_FACTOR)),
    now: options.now ?? Date.now,
  };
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
  private readonly cooldown?: ResolvedCooldown;
  private readonly cooldownState = new Map<string, CooldownEntry>();

  constructor(options: ProviderChainOptions) {
    this.credentials = options.credentials;
    this.catalog = options.catalog;
    this.usageRecorder = options.usageRecorder;
    this.costCalculator = options.costCalculator ?? defaultCostCalculator;
    this.defaultProvider = options.defaultProvider;
    this.cooldown = options.cooldown ? resolveCooldownOptions(options.cooldown) : undefined;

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
    return this.execute(task, chainOptions);
  }

  /**
   * Continues a task whose remote work failed after acceptance, starting at the
   * tier after the failed one. The failed tier is supplied through
   * `options.priorAttempts` (normally the `attempts` returned by `process`).
   *
   * Only call this after `queryStatus()` reported a definite `FAILED`; a submit
   * timeout or an unknown state must not be failed over, because the original
   * task may still run and be billed.
   */
  async failover(
    providerTaskId: string,
    task: ProviderTask,
    options: ProviderFailoverOptions = {},
  ): Promise<ProviderChainProcessResult> {
    const parsed = parseProviderTaskId(providerTaskId);
    if (!parsed) {
      return {
        error: {
          code: ErrorCode.INVALID_INPUT,
          message: `Invalid provider task id "${providerTaskId}"; expected "provider:taskId"`,
          recoverability: 'terminal',
        },
        attempts: [...(options.priorAttempts ?? [])],
      };
    }

    const priorAttempts = options.priorAttempts ?? [];
    const bindings = this.resolveBindings(task.model, task);
    const located = this.locateFailedBinding(
      priorAttempts,
      bindings,
      providerTaskId,
      parsed.providerName,
    );
    if (located.kind === 'missing') {
      return {
        error: {
          code: ErrorCode.NO_AVAILABLE_PROVIDER,
          message: `Provider "${parsed.providerName}" is not part of the resolved chain for model "${task.model}"; cannot fail over`,
          recoverability: 'terminal',
        },
        attempts: [...priorAttempts],
      };
    }
    if (located.kind === 'ambiguous') {
      return {
        error: {
          code: ErrorCode.INVALID_INPUT,
          message:
            `Cannot fail over task "${providerTaskId}": provider "${parsed.providerName}" appears ` +
            `${located.matchingBindings} time(s) in the resolved chain for model "${task.model}" and no matching accepted attempt was found. ` +
            'Pass the attempts returned by process() so the failed tier is unambiguous.',
          recoverability: 'terminal',
          details: {
            providerName: parsed.providerName,
            matchingBindings: located.matchingBindings,
          },
        },
        attempts: [...priorAttempts],
      };
    }
    if (!located.fromLedger && options.budgetPoints !== undefined) {
      // Without the ledger the spend of the accepted tier is unknown; starting from
      // zero would silently reset the task's budget.
      return {
        error: {
          code: ErrorCode.INVALID_INPUT,
          message:
            `Cannot enforce budgetPoints=${options.budgetPoints} for failover of "${providerTaskId}" without priorAttempts: ` +
            'the accepted tier may already have consumed budget. Pass the attempts returned by process(), or omit budgetPoints.',
          recoverability: 'terminal',
        },
        attempts: [...priorAttempts],
      };
    }
    const skipBindings = located.skipBindings;

    const failedAttempt = this.findAcceptedAttempt(
      priorAttempts,
      providerTaskId,
      parsed.providerName,
    );
    const failure = options.failure;
    const logicalModel = failedAttempt?.logicalModel ?? task.model;
    const providerName = failedAttempt?.providerName ?? parsed.providerName;
    const providerModel = failedAttempt?.providerModel ?? failure?.providerModel ?? providerName;

    // The accepted tier was already billed; record a failed event so hosts that
    // settle usage by provider task id do not keep it as a success. This happens
    // whether or not another tier remains.
    this.recordUsage(task, logicalModel, providerName, providerModel, 'failed', providerTaskId);

    if (skipBindings >= bindings.length) {
      const error: ProviderErrorInfo =
        priorAttempts.length > 1 && failure
          ? {
              code: ErrorCode.FAILED_REASON,
              message: `No provider tier remains after tier ${priorAttempts.length} (${parsed.providerName}); task ${providerTaskId} failed remotely`,
              recoverability: failure.recoverability,
              details: {
                cause: {
                  code: failure.code,
                  message: failure.message,
                  providerName: failure.providerName ?? parsed.providerName,
                  providerModel: failure.providerModel ?? null,
                },
                attempts: priorAttempts,
              },
            }
          : (failure ?? {
              code: ErrorCode.NO_AVAILABLE_PROVIDER,
              message: `No provider tier remains after tier ${priorAttempts.length} (${parsed.providerName})`,
              recoverability: 'terminal',
            });
      return { error, attempts: [...priorAttempts] };
    }

    const resume: ChainResume = {
      priorAttempts: [...priorAttempts],
      skipBindings,
      attemptedCount: priorAttempts.filter(
        (attempt) =>
          attempt.code !== ErrorCode.PROVIDER_CREDENTIAL_MISSING &&
          attempt.code !== ErrorCode.PROVIDER_COOLDOWN,
      ).length,
      estimatedSpent: priorAttempts.reduce(
        (sum, attempt) =>
          attempt.status === 'accepted' || attempt.status === 'succeeded'
            ? sum + this.estimateAttemptCost(attempt.logicalModel, task)
            : sum,
        0,
      ),
      fallbackFrom: {
        providerName,
        providerModel,
        code: failure?.code ?? failedAttempt?.code ?? ErrorCode.PROVIDER_ERROR,
        reason: failure?.message ?? failedAttempt?.message ?? 'Remote task failed',
      },
    };

    return this.execute(task, options, resume);
  }

  private async execute(
    task: ProviderTask,
    chainOptions: ProviderChainProcessOptions,
    resume?: ChainResume,
  ): Promise<ProviderChainProcessResult> {
    const attempts: ProviderTaskAttempt[] = resume ? [...resume.priorAttempts] : [];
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
        attempts,
      };
    }
    const budgetPoints = chainOptions.budgetPoints;
    let attemptedCount = resume?.attemptedCount ?? 0;
    let estimatedSpent = resume?.estimatedSpent ?? 0;
    let fallbackFrom: ProviderFallbackOrigin | null = resume?.fallbackFrom ?? null;
    const skipBindings = resume?.skipBindings ?? 0;

    for (const logicalModel of candidateModels) {
      const bindings = this.resolveBindings(logicalModel, task);
      let bindingIndex = -1;
      for (const binding of bindings) {
        bindingIndex += 1;
        if (bindingIndex < skipBindings) continue;
        const providerModel = this.resolveProviderModel(binding, task);
        const options: ProviderProcessOptions = {
          providerName: binding.providerName,
          providerModel,
          ...(chainOptions.signal !== undefined ? { signal: chainOptions.signal } : {}),
        };
        // 1-based binding ordinal. Equals `attempts.length + 1` on a fresh run (each
        // binding adds one attempt) and stays correct when resuming after skipped
        // bindings without a ledger.
        const tier = bindingIndex + 1;

        // Guard 0: cross-task cooldown. Like credential skips, cooled-down tiers
        // are recorded but do not count toward `maxAttempts`.
        const cooldownRemainingMs = this.cooldownRemainingMs(binding.providerName);
        if (cooldownRemainingMs > 0) {
          const error: ProviderErrorInfo = {
            code: ErrorCode.PROVIDER_COOLDOWN,
            message:
              `Provider "${binding.providerName}" is cooling down after repeated failures` +
              ` (${cooldownRemainingMs}ms remaining); skipping this binding`,
            recoverability: 'recoverable',
            providerName: binding.providerName,
            providerModel,
            retryAfterMs: cooldownRemainingMs,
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
          this.recordProviderFailure(binding.providerName, error);

          // A non-idempotent submission whose outcome is unknown (timeout,
          // network failure, or a 5xx/408 that may already have been accepted)
          // must not be re-dispatched on the next tier: the original job may
          // still be running and billing. Stop here, record the one failed
          // event and surface the original error with its requestOutcomeUnknown
          // marker instead of failing over.
          if (error.details?.requestOutcomeUnknown === true) {
            this.recordUsage(task, logicalModel, binding.providerName, providerModel, 'failed');
            return { error, attempts };
          }

          if (error.recoverability !== 'recoverable') {
            this.recordUsage(task, logicalModel, binding.providerName, providerModel, 'failed');
            return { error, attempts };
          }
          // Failed attempts produce no billable output and do not consume budget.
          continue;
        }
        estimatedSpent += attemptCost;
        this.recordProviderSuccess(binding.providerName);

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
          this.recordUsage(
            task,
            logicalModel,
            binding.providerName,
            providerModel,
            'accepted',
            providerTaskId,
          );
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
  async queryStatus(providerTaskId: string, task?: ProviderTask): Promise<ProviderTaskQueryResult> {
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

  /** Milliseconds left on the provider's cooldown, or 0 when it may be called. */
  private cooldownRemainingMs(providerName: string): number {
    if (!this.cooldown) return 0;
    const entry = this.cooldownState.get(providerName);
    if (!entry) return 0;
    const remaining = entry.until - this.cooldown.now();
    return remaining > 0 ? remaining : 0;
  }

  /** Counts a recoverable call failure and starts a cooldown once the threshold is hit. */
  private recordProviderFailure(providerName: string, error: ProviderErrorInfo): void {
    if (!this.cooldown || error.recoverability !== 'recoverable') return;
    const entry = this.cooldownState.get(providerName) ?? { failures: 0, until: 0 };
    entry.failures += 1;
    if (entry.failures >= this.cooldown.failureThreshold) {
      const exponent = entry.failures - this.cooldown.failureThreshold;
      const window = Math.min(
        this.cooldown.baseMs * this.cooldown.factor ** exponent,
        this.cooldown.maxMs,
      );
      entry.until = this.cooldown.now() + window;
    }
    this.cooldownState.set(providerName, entry);
  }

  /** Clears the failure streak (and any cooldown) after a call succeeds or is accepted. */
  private recordProviderSuccess(providerName: string): void {
    if (!this.cooldown) return;
    this.cooldownState.delete(providerName);
  }

  /**
   * Finds the position (count of bindings to skip) of the tier that accepted
   * `providerTaskId`.
   *
   * With a matching `accepted` attempt the tier comes from the ledger and is
   * authoritative (`fromLedger: true`). Without one, the provider name is used
   * only when it appears exactly once in the chain; duplicated bindings are
   * reported as `ambiguous` so callers can refuse instead of guessing.
   */
  private locateFailedBinding(
    priorAttempts: ProviderTaskAttempt[],
    bindings: ProviderBindingConfig[],
    providerTaskId: string,
    providerName: string,
  ): LocateResult {
    const acceptedIndex = priorAttempts.findIndex(
      (attempt) => attempt.status === 'accepted' && attempt.providerTaskId === providerTaskId,
    );
    if (acceptedIndex >= 0) {
      // `tier` is 1-based and counts skipped bindings too, so it is the binding index.
      const tier = priorAttempts[acceptedIndex]?.tier;
      const skipBindings =
        tier !== undefined && tier > 0
          ? Math.min(tier, bindings.length)
          : Math.min(acceptedIndex + 1, bindings.length);
      return { kind: 'located', skipBindings, fromLedger: true };
    }
    const matchingBindings = bindings.filter(
      (binding) => binding.providerName === providerName,
    ).length;
    if (matchingBindings === 1) {
      const providerIndex = bindings.findIndex((binding) => binding.providerName === providerName);
      return { kind: 'located', skipBindings: providerIndex + 1, fromLedger: false };
    }
    if (matchingBindings === 0) return { kind: 'missing' };
    return { kind: 'ambiguous', matchingBindings };
  }

  private findAcceptedAttempt(
    priorAttempts: ProviderTaskAttempt[],
    providerTaskId: string,
    providerName: string,
  ): ProviderTaskAttempt | undefined {
    return (
      priorAttempts.find(
        (attempt) => attempt.status === 'accepted' && attempt.providerTaskId === providerTaskId,
      ) ??
      priorAttempts.find(
        (attempt) => attempt.providerName === providerName && attempt.status === 'accepted',
      )
    );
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
    providerTaskId?: string,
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
        ...(providerTaskId !== undefined ? { providerTaskId } : {}),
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
      ? task.input.imageUrls.filter((url) => typeof url === 'string' && url.trim().length > 0)
          .length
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
