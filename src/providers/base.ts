import type {
  ModelCatalog,
  ProviderLogger,
  ProviderRuntimeOptions,
} from '../core/contracts';
import { HttpClient, type FetchLike, type HttpRequestConfig } from '../core/http';
import { ErrorCode, ProviderError, toProviderError, toProviderErrorInfo } from '../core/errors';
import type {
  CredentialProvider,
  ProviderProcessOptions,
  ProviderTask,
  ResolvedProviderCredential,
  TaskProcessResult,
} from '../core/types';

export type ProviderRequestConfig = Omit<HttpRequestConfig, 'providerName' | 'providerModel'>;

export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

/**
 * Shared plumbing for bundled providers: credentials, catalog defaults, the HTTP
 * client and conversion of thrown values into stable error results.
 */
export class BaseProvider {
  protected readonly credentials: CredentialProvider;
  protected readonly catalog?: ModelCatalog;
  protected readonly http: HttpClient;
  protected readonly fetchImpl: FetchLike;
  protected readonly env: Record<string, string | undefined>;
  protected readonly logger?: ProviderLogger;

  constructor(options: ProviderRuntimeOptions) {
    if (!options || !options.credentials) {
      throw new TypeError('Provider options require a credentials resolver');
    }
    this.credentials = options.credentials;
    if (options.catalog !== undefined) this.catalog = options.catalog;
    if (options.logger !== undefined) this.logger = options.logger;
    this.env = options.env ?? process.env;

    let catalogTimeout: number | undefined;
    try {
      catalogTimeout = options.catalog?.getDefaultTimeout();
    } catch {
      catalogTimeout = undefined;
    }
    const defaultTimeoutMs =
      options.timeoutMs ??
      (catalogTimeout !== undefined && Number.isFinite(catalogTimeout) && catalogTimeout > 0
        ? catalogTimeout
        : 30_000);

    this.http = new HttpClient({
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.retry !== undefined ? { retry: options.retry } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      defaultTimeoutMs,
    });
    this.fetchImpl = this.http.fetchImpl;
  }

  protected resolveCredential(providerName: string): ResolvedProviderCredential {
    return this.credentials.resolve(providerName);
  }

  protected requireApiKey(providerName: string): ResolvedProviderCredential {
    const credential = this.resolveCredential(providerName);
    if (!credential.apiKey) {
      throw new ProviderError(
        ErrorCode.PROVIDER_CREDENTIAL_MISSING,
        `No API key configured for provider "${providerName}"`,
        { recoverability: 'terminal', providerName, messageKey: 'PROVIDER_CREDENTIAL_MISSING' },
      );
    }
    return credential;
  }

  protected requestJson<T>(
    providerName: string,
    providerModel: string | undefined,
    url: string,
    config: ProviderRequestConfig = {},
  ): Promise<T> {
    return this.http.requestJson<T>(url, {
      ...config,
      providerName,
      ...(providerModel !== undefined ? { providerModel } : {}),
    });
  }

  protected toErrorResult(
    error: unknown,
    context: {
      providerName: string;
      providerModel?: string;
      fallbackCode: string;
    },
  ): TaskProcessResult {
    const info = toProviderErrorInfo(error, {
      providerName: context.providerName,
      providerModel: context.providerModel,
      fallbackCode: context.fallbackCode,
      fallbackRecoverability: 'terminal',
    });
    return {
      error: {
        ...info,
        providerName: context.providerName,
        ...(context.providerModel !== undefined ? { providerModel: context.providerModel } : {}),
      },
    };
  }

  protected normalizeError(
    error: unknown,
    context: {
      providerName: string;
      providerModel?: string;
      fallbackCode: string;
    },
  ): ProviderError {
    return toProviderError(error, {
      providerName: context.providerName,
      providerModel: context.providerModel,
      fallbackCode: context.fallbackCode,
      fallbackRecoverability: 'terminal',
    });
  }

  protected logInfo(message: string): void {
    this.logger?.info?.(message);
  }

  protected logWarn(message: string): void {
    this.logger?.warn?.(message);
  }

  protected logError(message: string): void {
    this.logger?.error?.(message);
  }

  protected unsupportedTask(providerName: string, task: ProviderTask): ProviderError {
    return new ProviderError(
      ErrorCode.UNSUPPORTED_TASK,
      `${providerName} does not support task type ${task.type}`,
      { recoverability: 'terminal', providerName, providerModel: task.model },
    );
  }

  protected providerModelFrom(
    task: ProviderTask,
    options?: ProviderProcessOptions,
  ): string {
    return options?.providerModel?.trim() || task.model;
  }
}
