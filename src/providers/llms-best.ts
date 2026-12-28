import type { ModelCatalog, ProviderRuntimeOptions } from '../core/contracts';
import {
  ErrorCode,
  isProviderError,
  ProviderError,
  toProviderError,
  upstreamFailure,
} from '../core/errors';
import type { ProviderRequestConfig } from './base';
import { asRecord, readNumber, readString } from '../core/json';
import { upstreamShapeError } from '../core/upstream-response';
import {
  ProviderTaskType,
  type AIProvider,
  type ProviderProcessOptions,
  type ProviderTask,
  type ProviderTaskQueryResult,
  type TaskProcessResult,
} from '../core/types';
import {
  MAX_VIDEO_REFERENCE_IMAGES,
  collectReferenceImages,
} from '../utils/build-multimodal-content';
import { BaseProvider, joinUrl } from './base';

type JsonRecord = Record<string, unknown>;
type LlmsBestModelFamily = 'seedance' | 'veo' | 'facetalk' | 'image';

interface LlmsBestUploadPart {
  field: string;
  blob: Blob;
  filename: string;
}

export const DEFAULT_LLMS_BEST_SEEDANCE_MODELS: readonly string[] = [
  'seedance-2',
  'seedance-2-cheap',
  'seedance-2-pro-720p',
  'seedance-2-480p',
  'seedance-2-720p',
  'seedance-2-1080p',
  'seedance-2-2k',
  'seedance-2-4k',
  'seedance-2.5-480p',
  'seedance-2.5-720p',
];

export const DEFAULT_LLMS_BEST_IMAGE_MODELS: readonly string[] = [
  'gpt-image-2',
  'gpt-image-2.5-flare',
  'gpt-image-2.6',
];

const SEEDANCE_BASE_MODEL = 'seedance-2';
const SEEDANCE_DEFAULT_RESOLUTION = '720p';
const SEEDANCE_ALLOWED_RATIOS = new Set([
  'adaptive',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
  '21:9',
]);
const KEYFRAME_ALLOWED_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];
const DEFAULT_MAX_REMOTE_FILE_BYTES = 50 * 1024 * 1024;
const REMOTE_FILE_TIMEOUT_MS = 120_000;

export interface LlmsBestModelsConfig {
  seedance?: readonly string[];
  image?: readonly string[];
  veoPrefixes?: readonly string[];
  facetalk?: readonly string[];
}

export interface LlmsBestProviderOptions extends ProviderRuntimeOptions {
  models?: LlmsBestModelsConfig;
  /** Maximum size of a remote asset downloaded for upload (default 50 MiB). */
  maxRemoteFileBytes?: number;
  /** Allow loopback/private/link-local hosts for remote assets (default false). */
  allowPrivateRemoteHosts?: boolean;
  /** Timeout for submit/status/image requests (default 120 seconds). */
  requestTimeoutMs?: number;
}

function resolutionHeight(value?: string): number | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === '2k') return 1440;
  if (normalized === '4k') return 2160;
  const matched = normalized.match(/^(\d+)p?$/);
  return matched?.[1] !== undefined ? Number(matched[1]) : undefined;
}

export function isLlmsBestSeedanceModel(
  model?: string,
  allowedModels: ReadonlySet<string> = new Set(DEFAULT_LLMS_BEST_SEEDANCE_MODELS),
): boolean {
  const normalized = model?.trim();
  return Boolean(normalized && allowedModels.has(normalized));
}

/**
 * Maps the logical `seedance-2` model to a concrete provider model for the requested
 * resolution. Prefixed provider models (for example `seedance-2-pro-720p`) pass through.
 * When a catalog is supplied, unsupported tiers are clamped to the nearest configured
 * resolution; without a catalog the tier is appended directly.
 */
export function resolveLlmsBestSeedanceProviderModel(
  model: string,
  resolution?: string,
  catalog?: ModelCatalog,
  onWarn?: (message: string) => void,
): string {
  const normalizedModel = model.trim();
  if (normalizedModel !== SEEDANCE_BASE_MODEL) return normalizedModel;

  const requestedResolution = resolution?.trim().toLowerCase() || SEEDANCE_DEFAULT_RESOLUTION;
  const option = catalog?.getVideoResolutionOption(normalizedModel, requestedResolution);
  if (option) return `${normalizedModel}-${option.value.toLowerCase()}`;

  const options = catalog?.getVideoResolutionOptions(normalizedModel) ?? [];
  if (options.length === 0) {
    return `${normalizedModel}-${requestedResolution}`;
  }

  const requestedHeight = resolutionHeight(requestedResolution);
  const firstOption = options[0];
  if (!firstOption) return `${normalizedModel}-${requestedResolution}`;
  const fallbackOption =
    options.find((item) => item.value.trim().toLowerCase() === SEEDANCE_DEFAULT_RESOLUTION) ??
    firstOption;

  let clampedOption = fallbackOption;
  if (requestedHeight !== undefined) {
    let closestHeight = resolutionHeight(fallbackOption.value);
    clampedOption = fallbackOption;
    for (const item of options) {
      const itemHeight = resolutionHeight(item.value);
      if (itemHeight === undefined) continue;
      if (closestHeight === undefined) {
        clampedOption = item;
        closestHeight = itemHeight;
        continue;
      }
      if (Math.abs(itemHeight - requestedHeight) < Math.abs(closestHeight - requestedHeight)) {
        clampedOption = item;
        closestHeight = itemHeight;
      }
    }
  }

  if (!option && clampedOption.value.trim().toLowerCase() !== requestedResolution) {
    onWarn?.(
      `LLMS.BEST Seedance resolution ${requestedResolution} is not supported; clamped to ${clampedOption.value}`,
    );
  }
  return `${normalizedModel}-${clampedOption.value.toLowerCase()}`;
}

function isChannelUnavailableMessage(message?: string): boolean {
  return typeof message === 'string' && /No available channel for model/i.test(message);
}

const MAX_REMOTE_REDIRECTS = 5;

function parseIPv4(host: string): number[] | null {
  const matched = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!matched) return null;
  const octets = [
    Number(matched[1] ?? Number.NaN),
    Number(matched[2] ?? Number.NaN),
    Number(matched[3] ?? Number.NaN),
    Number(matched[4] ?? Number.NaN),
  ];
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
    ? octets
    : null;
}

function parseIPv6Groups(rawHost: string): number[] | null {
  let host = rawHost.toLowerCase();
  const zoneIndex = host.indexOf('%');
  if (zoneIndex >= 0) {
    host = host.slice(0, zoneIndex);
  }
  const lastColon = host.lastIndexOf(':');
  if (lastColon < 0) return null;

  // Convert an embedded dotted IPv4 tail (for example `::ffff:127.0.0.1`) to hex groups.
  const tail = host.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIPv4(tail);
    if (!octets) return null;
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    const high = ((a << 8) | b).toString(16);
    const low = ((c << 8) | d).toString(16);
    host = `${host.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = host.split('::');
  if (halves.length > 2) return null;
  const left = (halves[0] ?? '') ? (halves[0] ?? '').split(':') : [];
  const right =
    halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;

  const groups =
    halves.length === 2
      ? [
          ...left,
          ...Array.from({ length: 8 - left.length - right.length }, () => '0'),
          ...right,
        ]
      : left;
  if (groups.length !== 8) return null;

  const parsed: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    parsed.push(Number.parseInt(group, 16));
  }
  return parsed;
}

function ipv4FromMappedGroups(groups: readonly number[]): number[] | null {
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  const mapped =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  // IPv4-compatible `::a.b.c.d` (deprecated, but still routable to IPv4 on some stacks).
  const compatible = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  // NAT64 well-known prefix `64:ff9b::/96`.
  const nat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;

  if (!mapped && !compatible && !nat64) return null;
  if (compatible && g6 === 0 && (g7 === 0 || g7 === 1)) return null;
  return [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
}

function isDisallowedIPv4(octets: readonly number[]): boolean {
  const first = octets[0] ?? 0;
  const second = octets[1] ?? 0;
  if (first === 0 || first === 10 || first === 127) return true;
  if (first === 100 && second >= 64 && second <= 127) return true;
  if (first === 169 && second === 254) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  return false;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  // Only literal IPv6 addresses contain `:`. Domain names such as `fcdn.example.com`
  // or `fc-assets.example` must not be mistaken for ULA prefixes.
  if (host.includes(':')) {
    const groups = parseIPv6Groups(host);
    if (!groups) return true;
    if (groups.every((group) => group === 0)) return true;
    if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
    const first = groups[0] ?? 0;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    const mappedIPv4 = ipv4FromMappedGroups(groups);
    return mappedIPv4 !== null && isDisallowedIPv4(mappedIPv4);
  }

  const ipv4 = parseIPv4(host);
  return ipv4 !== null && isDisallowedIPv4(ipv4);
}

/**
 * LLMS.BEST adapter — a third-party aggregation/relay gateway (community/experimental).
 *
 * Not affiliated with any model vendor. Supports Seedance video (multipart and an
 * Ark-compatible first/last-frame endpoint), Veo, FaceTalk lip-sync and GPT-Image
 * models. Model allow-lists are configurable through {@link LlmsBestProviderOptions}.
 */
export class LlmsBestProvider extends BaseProvider implements AIProvider {
  private readonly seedanceModels: ReadonlySet<string>;
  private readonly imageModels: ReadonlySet<string>;
  private readonly veoPrefixes: readonly string[];
  private readonly facetalkModels: ReadonlySet<string>;
  private readonly maxRemoteFileBytes: number;
  private readonly allowPrivateRemoteHosts: boolean;
  private readonly requestTimeoutMs: number;

  constructor(options: LlmsBestProviderOptions) {
    super(options);
    this.seedanceModels = new Set(options.models?.seedance ?? DEFAULT_LLMS_BEST_SEEDANCE_MODELS);
    this.imageModels = new Set(options.models?.image ?? DEFAULT_LLMS_BEST_IMAGE_MODELS);
    this.veoPrefixes = options.models?.veoPrefixes ?? ['veo3.1'];
    this.facetalkModels = new Set(options.models?.facetalk ?? ['facetalk']);
    const configuredMax = options.maxRemoteFileBytes;
    this.maxRemoteFileBytes =
      configuredMax !== undefined && Number.isFinite(configuredMax) && configuredMax > 0
        ? configuredMax
        : DEFAULT_MAX_REMOTE_FILE_BYTES;
    this.allowPrivateRemoteHosts = options.allowPrivateRemoteHosts ?? false;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  }

  async process(
    task: ProviderTask,
    options?: ProviderProcessOptions,
  ): Promise<TaskProcessResult> {
    const providerName = options?.providerName ?? 'llms-best';
    const providerModel = this.providerModelFrom(task, options);
    try {
      const credential = this.requireApiKey('llms-best');
      this.logInfo(
        `LLMS.BEST processing task ${task.id}: type=${task.type}, model=${providerModel}`,
      );
      const family = this.resolveModelFamily(providerModel);
      if (!family) {
        throw new ProviderError(
          ErrorCode.INVALID_INPUT,
          `LLMS.BEST does not support model "${providerModel}"`,
          { recoverability: 'terminal', providerName, providerModel },
        );
      }

      if (family === 'image') {
        if (
          task.type !== ProviderTaskType.IMAGE_GENERATION &&
          task.type !== ProviderTaskType.IMAGE_TO_IMAGE
        ) {
          throw new ProviderError(
            ErrorCode.UNSUPPORTED_TASK,
            `LLMS.BEST does not support task type ${task.type} for image model "${providerModel}"`,
            { recoverability: 'terminal', providerName, providerModel },
          );
        }
      } else if (
        task.type !== ProviderTaskType.VIDEO_GENERATION &&
        task.type !== ProviderTaskType.IMAGE_TO_VIDEO
      ) {
        throw new ProviderError(
          ErrorCode.UNSUPPORTED_TASK,
          `LLMS.BEST does not support task type ${task.type} for video model "${providerModel}"`,
          { recoverability: 'terminal', providerName, providerModel },
        );
      }

      return await this.createTask(task, family, providerModel, credential, providerName, options);
    } catch (error) {
      this.logError(`LLMS.BEST task ${task.id} failed`);
      return {
        error: this.toProviderError(task, error, providerModel, providerName).toInfo(),
      };
    }
  }

  async queryStatus(
    providerTaskId: string,
    task?: ProviderTask,
  ): Promise<ProviderTaskQueryResult> {
    try {
      const credential = this.requireApiKey('llms-best');
      const family = this.resolveModelFamily(task?.model);

      if (family === 'seedance') {
        if (task?.input.lastFrameUrl) {
          return await this.querySeedanceKeyframeStatus(providerTaskId, task, credential);
        }
        return await this.querySeedanceStatus(providerTaskId, task, credential);
      }
      if (family === 'veo' || family === 'facetalk') {
        return await this.queryVideosStatus(providerTaskId, task, credential);
      }

      try {
        return await this.querySeedanceStatus(providerTaskId, task, credential);
      } catch {
        return await this.queryVideosStatus(providerTaskId, task, credential);
      }
    } catch (error) {
      throw this.toProviderError(task, error, task?.model ?? '');
    }
  }

  private async createTask(
    task: ProviderTask,
    family: LlmsBestModelFamily,
    providerModel: string,
    credential: { apiKey: string; baseUrl: string },
    providerName: string,
    options?: ProviderProcessOptions,
  ): Promise<TaskProcessResult> {
    const signal = options?.signal;
    switch (family) {
      case 'seedance':
        if (task.input.lastFrameUrl) {
          return {
            providerTaskId: await this.createSeedanceKeyframeTask(
              task,
              providerModel,
              credential,
              signal,
            ),
          };
        }
        return {
          providerTaskId: await this.createSeedanceTask(task, providerModel, credential, signal),
        };
      case 'veo':
        return {
          providerTaskId: await this.createVeoTask(task, providerModel, credential, signal),
        };
      case 'facetalk':
        return {
          providerTaskId: await this.createFaceTalkTask(task, providerModel, credential, signal),
        };
      case 'image':
        return {
          output: {
            images: await this.createImageTask(task, providerModel, credential, signal),
          },
        };
      default:
        throw new ProviderError(
          ErrorCode.INVALID_INPUT,
          `LLMS.BEST does not support model "${providerModel}"`,
          { recoverability: 'terminal', providerName, providerModel },
        );
    }
  }

  private async createSeedanceTask(
    task: ProviderTask,
    providerModelOverride: string | undefined,
    credential: { apiKey: string; baseUrl: string },
    signal?: AbortSignal,
  ): Promise<string> {
    const model = providerModelOverride?.trim() || task.model?.trim();
    if (!model) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'LLMS.BEST Seedance requires a model', {
        recoverability: 'terminal',
        providerName: 'llms-best',
      });
    }
    const prompt = task.input.prompt?.trim();
    if (!prompt) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'LLMS.BEST Seedance requires a prompt', {
        recoverability: 'terminal',
        providerName: 'llms-best',
        providerModel: model,
      });
    }

    const duration = this.resolveDuration(task);
    const clampedDuration = Math.min(15, Math.max(4, duration));
    if (clampedDuration !== duration) {
      this.logWarn(
        `LLMS.BEST Seedance duration ${duration}s is outside 4-15s; clamped to ${clampedDuration}s`,
      );
    }

    const imageUrls = this.collectImageReferences(task);
    if (imageUrls.length > MAX_VIDEO_REFERENCE_IMAGES) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        `LLMS.BEST Seedance supports at most ${MAX_VIDEO_REFERENCE_IMAGES} reference images`,
        { recoverability: 'terminal', providerName: 'llms-best', providerModel: model },
      );
    }
    if (task.input.negativePrompt) {
      this.logWarn('LLMS.BEST Seedance does not support negativePrompt; ignoring it');
    }

    const resolvedModel = this.resolveSeedanceProviderModel(task, model);
    const uploadParts = await this.resolveSeedanceUploadParts(task, imageUrls);
    return this.submitSeedanceTask(
      task,
      prompt,
      clampedDuration,
      resolvedModel,
      uploadParts,
      credential,
      signal,
    );
  }

  private async createSeedanceKeyframeTask(
    task: ProviderTask,
    providerModelOverride: string | undefined,
    credential: { apiKey: string; baseUrl: string },
    signal?: AbortSignal,
  ): Promise<string> {
    const model = providerModelOverride?.trim() || task.model?.trim();
    if (!model) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'LLMS.BEST Seedance requires a model', {
        recoverability: 'terminal',
        providerName: 'llms-best',
      });
    }
    const rawPrompt = task.input.prompt?.trim();
    if (!rawPrompt) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'LLMS.BEST Seedance requires a prompt', {
        recoverability: 'terminal',
        providerName: 'llms-best',
        providerModel: model,
      });
    }
    const prompt = this.translatePromptRefs(task, rawPrompt);

    const firstFrameUrl = task.input.imageUrl?.trim();
    const lastFrameUrl = task.input.lastFrameUrl?.trim();
    if (!firstFrameUrl || !lastFrameUrl) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'LLMS.BEST first/last-frame mode requires both imageUrl and lastFrameUrl',
        { recoverability: 'terminal', providerName: 'llms-best', providerModel: model },
      );
    }
    if (task.input.imageUrls?.some((url) => url?.trim())) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'LLMS.BEST first/last-frame mode is mutually exclusive with reference images; pass only imageUrl and lastFrameUrl',
        { recoverability: 'terminal', providerName: 'llms-best', providerModel: model },
      );
    }
    if (task.input.videoUrl?.trim() || task.input.audioUrl?.trim()) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'LLMS.BEST first/last-frame mode does not support reference video or audio',
        { recoverability: 'terminal', providerName: 'llms-best', providerModel: model },
      );
    }

    const duration = Math.min(15, Math.max(4, this.resolveDuration(task)));
    const payload = {
      prompt,
      model,
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: firstFrameUrl }, role: 'first_frame' },
        { type: 'image_url', image_url: { url: lastFrameUrl }, role: 'last_frame' },
      ],
      ratio: this.resolveKeyframeRatio(task),
      duration,
      resolution: this.resolveKeyframeResolution(task),
      watermark: task.input.watermark ?? true,
    };

    const response = await this.request<JsonRecord>(
      model,
      this.resolveArkCompatibleTaskUrl(credential.baseUrl),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credential.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        timeout: this.requestTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
        expectation: 'LLMS.BEST JSON response',
        structureHint: 'not a task creation response',
      },
    );
    this.assertResponseOk(response, model);
    return this.requireTaskId(response, model);
  }

  private async querySeedanceKeyframeStatus(
    providerTaskId: string,
    task: ProviderTask | undefined,
    credential: { apiKey: string; baseUrl: string },
  ): Promise<ProviderTaskQueryResult> {
    return this.queryVideoTaskStatus(
      this.resolveArkCompatibleTaskUrl(credential.baseUrl, providerTaskId),
      providerTaskId,
      task,
      credential.apiKey,
    );
  }

  private resolveArkCompatibleTaskUrl(baseUrl: string, providerTaskId?: string): string {
    let origin = 'https://api.llms.best';
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      origin = 'https://api.llms.best';
    }
    const taskUrl = `${origin}/api/v3/contents/generations/tasks`;
    return providerTaskId ? `${taskUrl}/${encodeURIComponent(providerTaskId)}` : taskUrl;
  }

  private resolveKeyframeRatio(task: ProviderTask): string {
    const ratio = this.normalizeRatio(task.input.aspectRatio);
    if (ratio && KEYFRAME_ALLOWED_RATIOS.includes(ratio)) return ratio;
    const sizeRatio = this.resolveRatioFromSize(task.input.size);
    if (sizeRatio && KEYFRAME_ALLOWED_RATIOS.includes(sizeRatio)) return sizeRatio;
    return '16:9';
  }

  private resolveKeyframeResolution(task: ProviderTask): string {
    const normalized = task.input.resolution?.trim().toLowerCase();
    if (normalized && ['480p', '720p', '1080p'].includes(normalized)) return normalized;
    const sizeToResolution: Record<string, string> = {
      '1920*1080': '1080p',
      '1080*1920': '1080p',
      '1280*720': '720p',
      '720*1280': '720p',
      '832*480': '480p',
    };
    return task.input.size ? (sizeToResolution[task.input.size.trim()] ?? '720p') : '720p';
  }

  private async createVeoTask(
    task: ProviderTask,
    providerModelOverride: string | undefined,
    credential: { apiKey: string; baseUrl: string },
    signal?: AbortSignal,
  ): Promise<string> {
    const model = providerModelOverride?.trim() || task.model?.trim();
    if (!model) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'LLMS.BEST Veo requires a model', {
        recoverability: 'terminal',
        providerName: 'llms-best',
      });
    }
    const providerModel =
      this.catalog?.getVideoProviderModelId(model, task.input.resolution) ?? model;
    const prompt = task.input.prompt?.trim();
    if (!prompt) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'LLMS.BEST Veo requires a prompt', {
        recoverability: 'terminal',
        providerName: 'llms-best',
        providerModel: model,
      });
    }
    if (task.input.negativePrompt) {
      this.logWarn('LLMS.BEST Veo does not support negativePrompt; ignoring it');
    }

    const form = new FormData();
    form.append('model', providerModel);
    form.append('prompt', prompt);
    form.append('size', this.resolveVeoSize(task));
    form.append('enable_upsample', providerModel.endsWith('-4k') ? 'true' : 'false');

    const referenceUrl = this.resolvePrimaryReference(task);
    if (referenceUrl) {
      const file = await this.fetchRemoteFile(referenceUrl, 'input_reference');
      form.append('input_reference', file.blob, file.filename);
    }

    const response = await this.request<JsonRecord>(model, joinUrl(credential.baseUrl, '/videos'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential.apiKey}` },
      body: form,
      timeout: this.requestTimeoutMs,
      ...(signal !== undefined ? { signal } : {}),
      expectation: 'LLMS.BEST JSON response',
      structureHint: 'not a task creation response',
    });
    this.assertResponseOk(response, model);
    return this.requireTaskId(response, model);
  }

  private async createFaceTalkTask(
    task: ProviderTask,
    providerModelOverride: string | undefined,
    credential: { apiKey: string; baseUrl: string },
    signal?: AbortSignal,
  ): Promise<string> {
    const model = providerModelOverride?.trim() || task.model?.trim();
    if (!model) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'LLMS.BEST FaceTalk requires a model', {
        recoverability: 'terminal',
        providerName: 'llms-best',
      });
    }
    const avatarUrl = this.resolveAvatarReference(task);
    if (!avatarUrl) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'LLMS.BEST FaceTalk requires an avatar image',
        { recoverability: 'terminal', providerName: 'llms-best', providerModel: model },
      );
    }

    const faceTalk = task.input.providerOptions?.llmsBest;
    const prompt = task.input.prompt?.trim();
    const audioUrl = task.input.audioUrl?.trim();
    const audioId = faceTalk?.audioId?.trim();
    const voiceEngineId = faceTalk?.voiceEngineId?.trim();
    const hasVoicePrompt = Boolean(voiceEngineId && prompt);
    const hasCreateVoice = Boolean(prompt);

    if (!audioUrl && !audioId && !hasVoicePrompt && !hasCreateVoice) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'LLMS.BEST FaceTalk requires audioUrl, audioId, or a prompt (optionally with voiceEngineId)',
        { recoverability: 'terminal', providerName: 'llms-best', providerModel: model },
      );
    }

    const payload: Record<string, unknown> = { model, avatar_url: avatarUrl };
    if (audioUrl) {
      payload.audio_url = audioUrl;
    } else if (audioId) {
      payload.audio_id = audioId;
    } else if (hasVoicePrompt && prompt && voiceEngineId) {
      payload.use_voice = {
        voice_engine_id: voiceEngineId,
        language: this.resolveLanguage(faceTalk?.language, prompt),
        text: prompt,
      };
    } else if (prompt) {
      payload.create_voice = {
        language: this.resolveLanguage(faceTalk?.language, prompt),
        text: prompt,
      };
    }

    const response = await this.request<JsonRecord>(model, joinUrl(credential.baseUrl, '/videos'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credential.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      timeout: this.requestTimeoutMs,
      ...(signal !== undefined ? { signal } : {}),
      expectation: 'LLMS.BEST JSON response',
      structureHint: 'not a task creation response',
    });
    this.assertResponseOk(response, model);
    return this.requireTaskId(response, model);
  }

  private async querySeedanceStatus(
    providerTaskId: string,
    task: ProviderTask | undefined,
    credential: { apiKey: string; baseUrl: string },
  ): Promise<ProviderTaskQueryResult> {
    return this.queryVideoTaskStatus(
      joinUrl(credential.baseUrl, `/video/generations/${encodeURIComponent(providerTaskId)}`),
      providerTaskId,
      task,
      credential.apiKey,
    );
  }

  private async queryVideosStatus(
    providerTaskId: string,
    task: ProviderTask | undefined,
    credential: { apiKey: string; baseUrl: string },
  ): Promise<ProviderTaskQueryResult> {
    return this.queryVideoTaskStatus(
      joinUrl(credential.baseUrl, `/videos/${encodeURIComponent(providerTaskId)}`),
      providerTaskId,
      task,
      credential.apiKey,
    );
  }

  private async queryVideoTaskStatus(
    url: string,
    providerTaskId: string,
    task: ProviderTask | undefined,
    apiKey: string,
  ): Promise<ProviderTaskQueryResult> {
    const response = await this.request<JsonRecord>(task?.model, url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      expectation: 'LLMS.BEST JSON response',
      structureHint: 'not a task status response',
    });
    this.assertResponseOk(response, task?.model);

    const payload = this.extractPayload(response);
    const rawStatus = readString(payload, 'status', 'task_status');
    if (!rawStatus) {
      throw upstreamShapeError(
        response,
        'LLMS.BEST task status response with status / task_status',
        { providerName: 'llms-best', providerModel: task?.model },
        'missing status / task_status; an unknown state cannot be treated as RUNNING',
      );
    }
    const status = this.mapStatus(rawStatus);

    if (status === 'SUCCEEDED') {
      const videoUrl = this.extractVideoUrl(payload);
      if (!videoUrl) {
        throw new ProviderError(
          ErrorCode.PROVIDER_INVALID_OUTPUT,
          'LLMS.BEST task succeeded but returned no video_url',
          {
            recoverability: 'terminal',
            providerName: 'llms-best',
            providerModel: task?.model,
            providerTaskId,
          },
        );
      }
      return {
        status,
        output: {
          video: {
            url: videoUrl,
            duration: this.resolveDuration(task, payload),
            size: this.resolveOutputSize(task),
            providerName: 'llms-best',
            providerTaskId,
          },
        },
      };
    }

    if (status === 'FAILED') {
      const message = this.extractFailureMessage(response, payload);
      const error = upstreamFailure(message, {
        providerName: 'llms-best',
        providerModel: task?.model,
        providerTaskId,
        fallbackCode: ErrorCode.LLMS_BEST_ERROR,
        fallbackRecoverability: 'terminal',
      });
      return { status, error: error.toInfo() };
    }

    return { status };
  }

  private collectImageReferences(task: ProviderTask): string[] {
    return collectReferenceImages(task.input, 0);
  }

  private resolvePrimaryReference(task: ProviderTask): string | undefined {
    const firstGallery = (task.input.imageUrls ?? [])
      .map((url) => url.trim())
      .find((url) => url.length > 0);
    return task.input.imageUrl?.trim() || firstGallery || task.input.videoUrl?.trim();
  }

  private resolveAvatarReference(task: ProviderTask): string | undefined {
    const firstGallery = (task.input.imageUrls ?? [])
      .map((url) => url.trim())
      .find((url) => url.length > 0);
    return task.input.imageUrl?.trim() || firstGallery;
  }

  private resolveSeedanceRatio(task: ProviderTask, model: string): string {
    const ratio = this.normalizeRatio(task.input.aspectRatio);
    if (ratio && SEEDANCE_ALLOWED_RATIOS.has(ratio)) return ratio;
    const sizeRatio = this.resolveRatioFromSize(task.input.size);
    if (sizeRatio && SEEDANCE_ALLOWED_RATIOS.has(sizeRatio)) return sizeRatio;
    return model === 'seedance-2-cheap' ? '16:9' : 'adaptive';
  }

  private resolveSeedanceProviderModel(task: ProviderTask, model: string): string {
    return resolveLlmsBestSeedanceProviderModel(
      model,
      task.input.resolution,
      this.catalog,
      (message) => this.logWarn(message),
    );
  }

  private async resolveSeedanceUploadParts(
    task: ProviderTask,
    imageUrls: string[],
  ): Promise<LlmsBestUploadPart[]> {
    const uploadParts: LlmsBestUploadPart[] = [];
    for (const [index, imageUrl] of imageUrls.entries()) {
      const field = `image_${index + 1}`;
      const file = await this.fetchRemoteFile(imageUrl, field);
      uploadParts.push({ field, blob: file.blob, filename: file.filename });
    }
    const videoUrl = task.input.videoUrl?.trim();
    if (videoUrl) {
      const file = await this.fetchRemoteFile(videoUrl, 'reference_video');
      uploadParts.push({ field: 'video', blob: file.blob, filename: file.filename });
    }
    const audioUrl = task.input.audioUrl?.trim();
    if (audioUrl) {
      const file = await this.fetchRemoteFile(audioUrl, 'reference_audio');
      uploadParts.push({ field: 'audio', blob: file.blob, filename: file.filename });
    }
    return uploadParts;
  }

  private async submitSeedanceTask(
    task: ProviderTask,
    prompt: string,
    duration: number,
    providerModel: string,
    uploadParts: LlmsBestUploadPart[],
    credential: { apiKey: string; baseUrl: string },
    signal?: AbortSignal,
  ): Promise<string> {
    const form = new FormData();
    form.append('model', providerModel);
    form.append('prompt', prompt);
    form.append('duration', String(duration));
    form.append('ratio', this.resolveSeedanceRatio(task, providerModel));
    for (const part of uploadParts) {
      form.append(part.field, part.blob, part.filename);
    }

    const response = await this.request<JsonRecord>(
      providerModel,
      joinUrl(credential.baseUrl, '/video/generations'),
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${credential.apiKey}` },
        body: form,
        timeout: this.requestTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
        expectation: 'LLMS.BEST JSON response',
        structureHint: 'not a task creation response',
      },
    );
    this.assertResponseOk(response, providerModel);
    return this.requireTaskId(response, providerModel);
  }

  private resolveVeoSize(task: ProviderTask): string {
    const ratio = this.normalizeRatio(task.input.aspectRatio);
    if (ratio === '9:16' || ratio === '3:4') return '9x16';
    if (ratio === '16:9' || ratio === '21:9' || ratio === '4:3' || ratio === '1:1') {
      return '16x9';
    }
    const sizeRatio = this.resolveRatioFromSize(task.input.size);
    if (sizeRatio === '9:16' || sizeRatio === '3:4') return '9x16';
    return '16x9';
  }

  private resolveRatioFromSize(size?: string): string | undefined {
    if (!size) return undefined;
    const map: Record<string, string> = {
      '1920*1080': '16:9',
      '1280*720': '16:9',
      '832*480': '16:9',
      '1080*1920': '9:16',
      '720*1280': '9:16',
      '1024*1024': '1:1',
      '960*960': '1:1',
      '1024*768': '4:3',
      '768*1024': '3:4',
    };
    return map[size.trim()];
  }

  private normalizeRatio(ratio?: string): string | undefined {
    return ratio?.trim() || undefined;
  }

  private resolveDuration(task?: ProviderTask, payload?: JsonRecord): number {
    const payloadDuration = readNumber(payload, 'duration');
    if (payloadDuration !== undefined) return payloadDuration;
    return task?.input.duration ?? 5;
  }

  private resolveOutputSize(task?: ProviderTask): string {
    const model = task?.model;
    if (!model) return '1080p';
    const selected = task?.input.resolution?.trim();
    if (selected && this.catalog?.getVideoResolutionOption(model, selected)) {
      return selected;
    }
    if (isLlmsBestSeedanceModel(model, this.seedanceModels as Set<string>)) return '720p';
    const config = this.catalog?.getVideoModelConfig(model);
    const firstResolution = config?.resolutions?.[0];
    if (firstResolution) return firstResolution;
    if (model.endsWith('-4k')) return '4k';
    return '1080p';
  }

  private resolveLanguage(language: 'zh' | 'en' | undefined, text?: string): 'zh' | 'en' {
    if (language) return language;
    return /[\u4e00-\u9fa5]/.test(text ?? '') ? 'zh' : 'en';
  }

  private resolveModelFamily(model?: string): LlmsBestModelFamily | null {
    const normalized = model?.trim();
    if (!normalized) return null;
    if (this.seedanceModels.has(normalized)) return 'seedance';
    if (this.veoPrefixes.some((prefix) => normalized.startsWith(prefix))) return 'veo';
    if (this.facetalkModels.has(normalized)) return 'facetalk';
    if (this.imageModels.has(normalized)) return 'image';
    return null;
  }

  private async createImageTask(
    task: ProviderTask,
    providerModel: string,
    credential: { apiKey: string; baseUrl: string },
    signal?: AbortSignal,
  ): Promise<Array<{ url: string; size?: string }>> {
    const prompt = task.input.prompt?.trim();
    if (!prompt) {
      throw new ProviderError(ErrorCode.INVALID_INPUT, 'LLMS.BEST image generation requires a prompt', {
        recoverability: 'terminal',
        providerName: 'llms-best',
        providerModel,
      });
    }
    const payload: Record<string, unknown> = {
      model: providerModel,
      prompt,
      size: task.input.size || '1024x1024',
    };
    const referenceImages = [task.input.imageUrl, ...(task.input.imageUrls ?? [])]
      .filter((url): url is string => Boolean(url?.trim()))
      .map((url) => url.trim());
    if (referenceImages.length > 0) payload.image_urls = referenceImages;

    const response = await this.request<JsonRecord>(
      providerModel,
      joinUrl(credential.baseUrl, '/images/generations'),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credential.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        timeout: this.requestTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
        expectation: 'LLMS.BEST JSON response',
        structureHint: 'not an image generation response',
      },
    );
    this.assertResponseOk(response, providerModel);
    const images = this.extractImageUrls(response);
    if (images.length === 0) {
      throw upstreamShapeError(
        response,
        'image generation response with data[].url',
        { providerName: 'llms-best', providerModel },
        'no image URLs found',
      );
    }
    return images.map((url) => ({ url, size: task.input.size }));
  }

  private mapStatus(status?: string): ProviderTaskQueryResult['status'] {
    switch (status?.toLowerCase()) {
      case 'queued':
      case 'pending':
        return 'PENDING';
      case 'in_progress':
      case 'processing':
      case 'running':
        return 'RUNNING';
      case 'success':
      case 'succeeded':
      case 'completed':
      case 'done':
        return 'SUCCEEDED';
      case 'failure':
      case 'failed':
      case 'cancelled':
      case 'canceled':
        return 'FAILED';
      default:
        return 'RUNNING';
    }
  }

  private extractPayload(data: JsonRecord): JsonRecord {
    return asRecord(data.data) ?? data;
  }

  private requireTaskId(data: JsonRecord, providerModel?: string): string {
    const taskId = this.extractTaskId(data);
    if (taskId) return taskId;
    throw upstreamShapeError(
      data,
      'LLMS.BEST task creation response with task_id / taskId / id',
      { providerName: 'llms-best', providerModel },
      'missing task_id / taskId / id',
    );
  }

  private extractTaskId(data: JsonRecord): string | undefined {
    const payload = this.extractPayload(data);
    return (
      readString(payload, 'task_id', 'taskId', 'id') ?? readString(data, 'task_id', 'taskId', 'id')
    );
  }

  private extractVideoUrl(payload: JsonRecord): string | undefined {
    const nested = asRecord(payload.output) ?? asRecord(payload.data);
    return readString(nested, 'video_url', 'result_url') ?? readString(payload, 'video_url', 'result_url');
  }

  private extractImageUrls(data: JsonRecord): string[] {
    if (Array.isArray(data.data)) {
      return data.data
        .map((item) => readString(item, 'url'))
        .filter((url): url is string => Boolean(url));
    }
    const payload = this.extractPayload(data);
    const nested = Array.isArray(payload.output)
      ? payload.output
      : Array.isArray(payload.data)
        ? payload.data
        : null;
    if (!nested) return [];
    return nested
      .map((item) => readString(item, 'url'))
      .filter((url): url is string => Boolean(url));
  }

  private extractFailureMessage(response: JsonRecord, payload: JsonRecord): string {
    const nested = asRecord(payload.output) ?? asRecord(payload.data);
    return (
      readString(nested, 'reason', 'message') ??
      readString(payload, 'reason', 'message') ??
      readString(response, 'reason', 'message') ??
      'LLMS.BEST task failed'
    );
  }

  private assertResponseOk(data: JsonRecord, providerModel?: string): void {
    const topLevelError = asRecord(data.error);
    const errorMessage =
      readString(topLevelError, 'message', 'reason') ?? readString(data, 'message', 'reason');
    if (topLevelError && errorMessage) {
      this.throwResponseError(errorMessage, providerModel);
    }

    const code = data.code;
    if (code === undefined || code === null) return;
    if (typeof code === 'number') {
      if (code >= 200 && code < 300) return;
      this.throwResponseError(
        readString(data, 'message', 'reason') ?? `LLMS.BEST response error: ${code}`,
        providerModel,
      );
    }
    const normalized = typeof code === 'string' ? code.trim().toLowerCase() : '';
    if (['success', 'ok', '0', '200'].includes(normalized)) return;
    this.throwResponseError(
      readString(data, 'message', 'reason') ?? `LLMS.BEST response error: ${String(code)}`,
      providerModel,
    );
  }

  private throwResponseError(message: string, providerModel?: string): never {
    if (isChannelUnavailableMessage(message)) {
      throw new ProviderError(ErrorCode.MODEL_CHANNEL_UNAVAILABLE, message, {
        recoverability: 'recoverable',
        providerName: 'llms-best',
        providerModel,
      });
    }
    throw upstreamFailure(message, {
      providerName: 'llms-best',
      providerModel,
      fallbackCode: ErrorCode.LLMS_BEST_ERROR,
      fallbackRecoverability: 'terminal',
    });
  }

  private toProviderError(
    task: ProviderTask | undefined,
    error: unknown,
    providerModel?: string,
    providerName = 'llms-best',
  ): ProviderError {
    const message = error instanceof Error ? error.message : String(error);
    const model = providerModel?.trim() || task?.model || '';
    if (
      (isProviderError(error) && error.code === ErrorCode.MODEL_CHANNEL_UNAVAILABLE) ||
      isChannelUnavailableMessage(message)
    ) {
      const kind = this.imageModels.has(model.trim()) ? 'image' : 'video';
      return new ProviderError(
        ErrorCode.MODEL_CHANNEL_UNAVAILABLE,
        `The ${kind} model channel is temporarily unavailable (${model}). Try again later or switch models.`,
        {
          recoverability: 'recoverable',
          providerName,
          providerModel: model,
          cause: error,
          messageKey: 'MODEL_CHANNEL_UNAVAILABLE',
        },
      );
    }
    return toProviderError(error, {
      providerName,
      providerModel: model,
      fallbackCode: ErrorCode.LLMS_BEST_ERROR,
      fallbackRecoverability: 'terminal',
    });
  }

  private request<T>(
    providerModel: string | undefined,
    url: string,
    config: ProviderRequestConfig,
  ): Promise<T> {
    return this.requestJson<T>('llms-best', providerModel, url, {
      ...config,
      retryOn: (error) =>
        isChannelUnavailableMessage(error.message) ||
        error.code === ErrorCode.MODEL_CHANNEL_UNAVAILABLE,
    });
  }

  private translatePromptRefs(task: ProviderTask, prompt: string): string {
    if (task.input.providerOptions?.llmsBest?.promptRefStyle !== 'image') return prompt;
    return prompt.replace(/@图片(\d+)/g, '图$1');
  }

  private validateRemoteAssetUrl(rawUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new ProviderError(
        ErrorCode.REMOTE_FILE_ERROR,
        `Invalid remote asset URL: ${rawUrl}`,
        { recoverability: 'terminal', providerName: 'llms-best' },
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ProviderError(
        ErrorCode.REMOTE_FILE_ERROR,
        'Remote assets must use http or https URLs',
        {
          recoverability: 'terminal',
          providerName: 'llms-best',
          details: { protocol: parsed.protocol },
        },
      );
    }
    if (!this.allowPrivateRemoteHosts && isPrivateOrLoopbackHost(parsed.hostname)) {
      throw new ProviderError(
        ErrorCode.REMOTE_FILE_ERROR,
        'Remote asset host is not allowed (loopback, private or link-local address)',
        {
          recoverability: 'terminal',
          providerName: 'llms-best',
          details: { host: parsed.hostname },
        },
      );
    }
    return parsed;
  }

  private async fetchRemoteResponse(
    startUrl: string,
    signal: AbortSignal,
  ): Promise<{ response: Response; finalUrl: string }> {
    let currentUrl = this.validateRemoteAssetUrl(startUrl);

    for (let redirects = 0; ; redirects += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(currentUrl.href, { signal, redirect: 'manual' });
      } catch (error) {
        if (signal.aborted) {
          throw new ProviderError(
            ErrorCode.TIMEOUT,
            `Remote asset download timed out after ${REMOTE_FILE_TIMEOUT_MS}ms`,
            { recoverability: 'recoverable', providerName: 'llms-best', cause: error },
          );
        }
        throw new ProviderError(
          ErrorCode.NETWORK_ERROR,
          `Failed to download remote asset: ${error instanceof Error ? error.message : String(error)}`,
          { recoverability: 'recoverable', providerName: 'llms-best', cause: error },
        );
      }

      if (response.status >= 300 && response.status < 400) {
        if (redirects >= MAX_REMOTE_REDIRECTS) {
          if (response.body) {
            try {
              await response.body.cancel();
            } catch {
              // Ignore body-cancel failures on redirect responses.
            }
          }
          throw new ProviderError(
            ErrorCode.REMOTE_FILE_ERROR,
            `Too many redirects while downloading remote asset (max ${MAX_REMOTE_REDIRECTS})`,
            {
              recoverability: 'terminal',
              providerName: 'llms-best',
              details: { redirects, url: currentUrl.href },
            },
          );
        }
        const location = response.headers.get('location')?.trim();
        if (response.body) {
          try {
            await response.body.cancel();
          } catch {
            // Ignore body-cancel failures on redirect responses.
          }
        }
        if (!location) {
          throw new ProviderError(
            ErrorCode.REMOTE_FILE_ERROR,
            `Redirect response is missing a Location header (HTTP ${response.status})`,
            {
              recoverability: 'terminal',
              providerName: 'llms-best',
              details: { status: response.status, url: currentUrl.href },
            },
          );
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new ProviderError(
            ErrorCode.REMOTE_FILE_ERROR,
            `Invalid redirect URL: ${location}`,
            { recoverability: 'terminal', providerName: 'llms-best' },
          );
        }
        // Re-validate protocol and host for every redirect target before fetching it.
        currentUrl = this.validateRemoteAssetUrl(nextUrl.href);
        continue;
      }

      return { response, finalUrl: currentUrl.href };
    }
  }

  private async fetchRemoteFile(
    url: string,
    fallbackName: string,
  ): Promise<{ blob: Blob; filename: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_FILE_TIMEOUT_MS);
    try {
      const { response, finalUrl } = await this.fetchRemoteResponse(url, controller.signal);
      if (!response.ok) {
        throw new ProviderError(
          ErrorCode.REMOTE_FILE_ERROR,
          `Failed to download remote asset: HTTP ${response.status} ${finalUrl}`,
          {
            recoverability: 'terminal',
            providerName: 'llms-best',
            status: response.status,
          },
        );
      }

      const contentType =
        response.headers.get('content-type')?.split(';', 2)[0]?.trim() ||
        this.guessContentType(finalUrl);
      const bytes = await this.readResponseBytes(response);
      return {
        blob: new Blob([bytes], { type: contentType }),
        filename: this.buildFilename(finalUrl, fallbackName, contentType),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async readResponseBytes(response: Response): Promise<Uint8Array<ArrayBuffer>> {
    const declaredLength = Number(response.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declaredLength) && declaredLength > this.maxRemoteFileBytes) {
      throw new ProviderError(
        ErrorCode.REMOTE_FILE_ERROR,
        `Remote asset exceeds the ${this.maxRemoteFileBytes}-byte limit`,
        { recoverability: 'terminal', providerName: 'llms-best' },
      );
    }

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > this.maxRemoteFileBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ProviderError(
            ErrorCode.REMOTE_FILE_ERROR,
            `Remote asset exceeds the ${this.maxRemoteFileBytes}-byte limit`,
            { recoverability: 'terminal', providerName: 'llms-best' },
          );
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
    }

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > this.maxRemoteFileBytes) {
      throw new ProviderError(
        ErrorCode.REMOTE_FILE_ERROR,
        `Remote asset exceeds the ${this.maxRemoteFileBytes}-byte limit`,
        { recoverability: 'terminal', providerName: 'llms-best' },
      );
    }
    return new Uint8Array(buffer);
  }

  private buildFilename(url: string, fallbackName: string, contentType: string): string {
    try {
      const pathname = new URL(url).pathname;
      const rawName = pathname.split('/').pop();
      if (rawName && rawName.includes('.')) return rawName;
    } catch {
      // fall through to fallback name
    }
    return `${fallbackName}${this.getExtension(contentType)}`;
  }

  private guessContentType(url: string): string {
    const lower = url.toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.mp4')) return 'video/mp4';
    if (lower.endsWith('.mov')) return 'video/quicktime';
    if (lower.endsWith('.mp3')) return 'audio/mpeg';
    if (lower.endsWith('.wav')) return 'audio/wav';
    return 'image/jpeg';
  }

  private getExtension(contentType: string): string {
    switch (contentType) {
      case 'image/png':
        return '.png';
      case 'image/webp':
        return '.webp';
      case 'image/gif':
        return '.gif';
      case 'video/mp4':
        return '.mp4';
      case 'video/quicktime':
        return '.mov';
      case 'audio/mpeg':
        return '.mp3';
      case 'audio/wav':
        return '.wav';
      default:
        return '.jpg';
    }
  }
}
