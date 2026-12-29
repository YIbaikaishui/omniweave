export const ProviderTaskType = {
  IMAGE_GENERATION: 'IMAGE_GENERATION',
  IMAGE_TO_IMAGE: 'IMAGE_TO_IMAGE',
  VIDEO_GENERATION: 'VIDEO_GENERATION',
  IMAGE_TO_VIDEO: 'IMAGE_TO_VIDEO',
  VIDEO_TO_VIDEO: 'VIDEO_TO_VIDEO',
  TEXT_TO_SPEECH: 'TEXT_TO_SPEECH',
  COMPOSE_VIDEO: 'COMPOSE_VIDEO',
} as const;

export type ProviderTaskType = (typeof ProviderTaskType)[keyof typeof ProviderTaskType];

export type ProviderErrorRecoverability = 'recoverable' | 'terminal';

export interface ProviderFallbackOrigin {
  providerName: string;
  providerModel: string;
  code: string;
  reason: string;
}

export interface ProviderTaskAttempt {
  logicalModel: string;
  providerName: string;
  providerModel: string;
  status: 'accepted' | 'failed' | 'succeeded';
  code?: string;
  message?: string;
  providerTaskId?: string | null;
  recoverability?: ProviderErrorRecoverability;
  /** 1-based channel tier: 1 is the primary binding, 2+ are fallbacks. */
  tier?: number;
  /** Set when this tier was reached because the previous tier failed. */
  fallbackFrom?: ProviderFallbackOrigin | null;
}

export interface WanxTaskOptions {
  /** Mask image URL for Qwen image editing. */
  maskImageUrl?: string;
  /** Outpainting directions such as `top`, `bottom`, `left`, `right`. */
  expandDirection?: string[];
  /** Outpainting expansion ratio (default 1.5). */
  expandRatio?: number;
  /** Outpainting canvas size, for example `2048x2048`. */
  canvasSize?: string;
  /**
   * Prompt reference token handling. `at-image` (default) keeps the prompt as-is.
   * `image` opts into rewriting `@图片N` to `图N` for providers that use that convention.
   */
  promptRefStyle?: 'at-image' | 'image';
  /** Override the default image model (`wan2.6-t2i`). */
  imageModel?: string;
  /** Override the default text-to-video model (`wan2.6-t2v`). */
  videoModel?: string;
  /** Override the default image-to-video model (`wan2.6-i2v`). */
  imageToVideoModel?: string;
}

export interface LlmsBestTaskOptions {
  /** Existing voice id for FaceTalk lip-sync. */
  audioId?: string;
  /** Voice engine id for FaceTalk `use_voice`. */
  voiceEngineId?: string;
  /** Language hint for FaceTalk; inferred from the prompt when omitted. */
  language?: 'zh' | 'en';
  /**
   * Prompt reference token handling. `at-image` (default) keeps the prompt as-is.
   * `image` opts into rewriting `@图片N` to `图N`.
   */
  promptRefStyle?: 'at-image' | 'image';
  /** Replace the built-in Seedance model allow-list for this task. */
  seedanceModels?: string[];
  /** Replace the built-in image model allow-list for this task. */
  imageModels?: string[];
}

export interface MiniMaxTaskOptions {
  voice?: string;
  model?: string;
  speed?: number;
  pitch?: number;
  volume?: number;
}

export interface ProviderOptions {
  ark?: Record<string, unknown>;
  wanx?: WanxTaskOptions;
  llmsBest?: LlmsBestTaskOptions;
  agnes?: Record<string, unknown>;
  sensenova?: Record<string, unknown>;
  minimax?: MiniMaxTaskOptions;
  [provider: string]: unknown;
}

export interface ProviderTaskInput {
  prompt?: string;
  negativePrompt?: string;
  size?: string;
  aspectRatio?: string;
  n?: number;
  duration?: number;
  imageUrl?: string;
  /** Last-frame image URL. With `imageUrl`, switches to first/last-frame mode. */
  lastFrameUrl?: string;
  imageUrls?: string[];
  videoUrl?: string;
  sourceVideoUrl?: string;
  audioUrl?: string;
  resolution?: string;
  watermark?: boolean;
  generateAudio?: boolean;
  /** Provider-specific options. Core fields stay provider-neutral. */
  providerOptions?: ProviderOptions;
}

export interface ImageOutput {
  url: string;
  size?: string;
}

export interface VideoOutput {
  url: string;
  duration: number;
  size: string;
  providerName?: string;
  providerTaskId?: string | null;
}

export interface AudioOutput {
  url: string;
  duration: number;
  format: string;
}

export interface ProviderTaskOutput {
  images?: ImageOutput[];
  video?: VideoOutput;
  audio?: AudioOutput;
}

export interface ProviderTask {
  id: string;
  type: ProviderTaskType;
  model: string;
  input: ProviderTaskInput;
  output?: ProviderTaskOutput | null;
  /** Optional caller metadata copied onto usage events (for example `{ tenantId }`). */
  meta?: Record<string, unknown>;
}

export interface RetryConfig {
  maxRetries: number;
  baseDelay: number;
  maxDelay: number;
  /** Exponential backoff factor. Defaults to 2. */
  factor?: number;
  /** Jitter fraction in [0, 1]. Defaults to 0.2. */
  jitter?: number;
  /**
   * Retry idempotent methods only (GET, HEAD, OPTIONS, DELETE). Defaults to false.
   *
   * When enabled, non-idempotent submissions (POST, PUT, PATCH) are sent once:
   * the default rules never resend them, because a timeout, network failure or
   * 5xx/408 response may already have been accepted and billed upstream. An
   * explicit `retryOn` opt-in still applies, and a failure whose outcome is
   * unknown carries `details.requestOutcomeUnknown: true`, which stops provider
   * chains from re-dispatching the task on another tier.
   */
  idempotentOnly?: boolean;
}

export interface RequestConfig {
  method: 'GET' | 'POST' | 'DELETE' | 'PUT' | 'PATCH';
  headers?: Record<string, string>;
  body?: BodyInit;
  timeout?: number;
  retry?: RetryConfig;
  signal?: AbortSignal;
}

export interface ProviderErrorInfo {
  code: string;
  message: string;
  recoverability: ProviderErrorRecoverability;
  providerName?: string;
  providerModel?: string;
  providerTaskId?: string | null;
  details?: Record<string, unknown> | null;
  /** HTTP status when the failure came from an upstream HTTP response. */
  status?: number;
  /** Server-requested retry delay when present. */
  retryAfterMs?: number;
  /** Optional i18n key so hosts can localize messages without parsing English text. */
  messageKey?: string;
}

export interface ProviderProcessOptions {
  providerName?: string;
  providerModel?: string;
  signal?: AbortSignal;
}

export interface TaskProcessResult {
  output?: ProviderTaskOutput;
  providerTaskId?: string;
  error?: ProviderErrorInfo;
}

export type ProviderTaskStatus = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';

export interface ProviderTaskQueryResult {
  status: ProviderTaskStatus;
  output?: ProviderTaskOutput;
  error?: ProviderErrorInfo;
}

export interface AIProvider {
  process(task: ProviderTask, options?: ProviderProcessOptions): Promise<TaskProcessResult>;
  queryStatus?(providerTaskId: string, task?: ProviderTask): Promise<ProviderTaskQueryResult>;
  cancel?(providerTaskId: string, task?: ProviderTask): Promise<boolean>;
}

export type ModelTaskType =
  'IMAGE_GENERATION' | 'IMAGE_TO_IMAGE' | 'VIDEO_GENERATION' | 'IMAGE_TO_VIDEO' | 'VIDEO_TO_VIDEO';

export type ProviderBindingRouteMode =
  | 'text-to-video'
  | 'first-frame-image-to-video'
  | 'first-last-frame-image-to-video'
  | 'reference-to-video'
  | 'video-edit';

export interface ProviderBindingMatchContext {
  hasPrimaryImage?: boolean;
  hasLastFrameImage?: boolean;
  referenceImageCount?: number;
  hasReferenceVideo?: boolean;
  hasReferenceAudio?: boolean;
  hasSourceVideo?: boolean;
}

export interface ProviderBindingConfig {
  providerName: string;
  providerModel: string;
  taskTypes: ModelTaskType[];
  routeMode?: ProviderBindingRouteMode;
  priority: number;
  enabled: boolean;
  supportedResolutions?: string[];
  resolutionProviderModels?: Record<string, string>;
  supportsReferenceVideo?: boolean;
  supportsReferenceAudio?: boolean;
}

export interface VideoResolutionOption {
  value: string;
  label: string;
  cost: number;
  provider_model?: string;
  quality_tier?: string;
  speed_tier?: string;
}

export interface VideoModelConfig {
  id: string;
  name?: string;
  cost?: number;
  type?: string;
  providerChain?: ProviderBindingConfig[];
  resolutions?: string[];
  resolution_options?: VideoResolutionOption[];
  variants?: VideoModelVariantConfig[];
  fallbackModels?: string[];
}

export interface VideoModelVariantConfig {
  id: string;
  name?: string;
  cost?: number;
  type?: string;
  routeMode?: ProviderBindingRouteMode;
  taskTypes?: ModelTaskType[];
  priority?: number;
  providerChain?: ProviderBindingConfig[];
  resolutions?: string[];
  resolution_options?: VideoResolutionOption[];
}

export const DEFAULT_RETRY: RetryConfig = {
  maxRetries: 3,
  baseDelay: 1000,
  maxDelay: 10000,
  factor: 2,
  jitter: 0.2,
};

export type UsageStatus = 'accepted' | 'succeeded' | 'failed';

/** Cost and attribution event emitted by the chain for every billable outcome. */
export interface UsageEvent {
  taskId: string | null;
  model: string;
  provider: string;
  providerModel: string;
  taskType: string;
  resolution: string | null;
  duration: number | null;
  n: number;
  unitPrice: number;
  estimatedCost: number;
  estimated: boolean;
  status: UsageStatus;
  /**
   * Prefixed provider task id when the event is tied to one remote task
   * (accepted events and the failed event written on failover). Lets hosts
   * reconcile a failed remote task with the usage row it superseded.
   */
  providerTaskId?: string;
  meta?: Record<string, unknown>;
}

/** Backwards-friendly alias for {@link UsageEvent}. */
export type GenerationUsageRecordInput = UsageEvent;

export interface UsageRecorder {
  record(event: UsageEvent): void;
}

/** Backwards-friendly alias for {@link UsageRecorder}. */
export type GenerationUsageRecorderPort = UsageRecorder;

export interface CostInput {
  unitPrice: number;
  n: number;
  duration: number | null;
  taskType?: string;
}

export type CostCalculator = (input: CostInput) => number;

export interface ResolvedProviderCredential {
  apiKey: string;
  baseUrl: string;
}

export interface CredentialProvider {
  resolve(providerName: string): ResolvedProviderCredential;
  hasCredentials?(providerName: string): boolean;
}
