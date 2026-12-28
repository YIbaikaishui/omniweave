import { ErrorCode, ProviderError, isProviderError } from './errors';

export interface UpstreamResponseSnapshot {
  status: number;
  contentType: string;
  bodyPreview: string;
  finalUrl?: string;
  redirected: boolean;
  bodySkipped: boolean;
  redirectFirstStatus?: number;
}

export interface UpstreamResponseContext {
  providerName?: string;
  providerModel?: string;
  apiBaseUrl?: string;
}

export const UPSTREAM_BODY_PREVIEW_LIMIT = 80;

const DEFAULT_STRUCTURE_HINT = 'it does not match the expected JSON structure';

/**
 * Upstream returned a response that is not the expected JSON object: an HTML page,
 * an empty body, JSON `null`, or a non-JSON gateway message.
 */
export class LlmUpstreamResponseError extends ProviderError {
  static readonly code = ErrorCode.UPSTREAM_RESPONSE_INVALID;

  readonly contentType?: string;
  readonly bodyPreview?: string;
  readonly context?: UpstreamResponseContext;
  readonly snapshot?: UpstreamResponseSnapshot | null;

  constructor(
    message: string,
    snapshot?: UpstreamResponseSnapshot | null,
    context?: UpstreamResponseContext,
  ) {
    super(ErrorCode.UPSTREAM_RESPONSE_INVALID, message, {
      recoverability: 'terminal',
      providerName: context?.providerName,
      providerModel: context?.providerModel,
      status: snapshot?.status,
      details: snapshot
        ? {
            status: snapshot.status,
            contentType: snapshot.contentType,
            bodyPreview: snapshot.bodyPreview,
            ...(snapshot.finalUrl ? { finalUrl: snapshot.finalUrl } : {}),
            redirected: snapshot.redirected,
          }
        : null,
      messageKey: 'UPSTREAM_RESPONSE_INVALID',
    });
    this.name = 'LlmUpstreamResponseError';
    this.context = context;
    this.snapshot = snapshot;
    if (snapshot?.contentType !== undefined) this.contentType = snapshot.contentType;
    if (snapshot?.bodyPreview !== undefined) this.bodyPreview = snapshot.bodyPreview;
  }
}

/** Collapses whitespace and keeps the first `maxLength` characters of a response body. */
export function bodySnippet(
  bodyText: string,
  maxLength: number = UPSTREAM_BODY_PREVIEW_LIMIT,
): string {
  const normalized = bodyText.replace(/\s+/g, ' ').trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}…` : normalized;
}

function describeBodyKind(
  snapshot: UpstreamResponseSnapshot,
  structureHint: string = DEFAULT_STRUCTURE_HINT,
): string {
  const contentType = snapshot.contentType.toLowerCase();
  if (snapshot.bodySkipped && contentType.includes('text/event-stream')) {
    return 'SSE stream';
  }
  if (!snapshot.bodyPreview) {
    return 'an empty body';
  }
  if (snapshot.bodyPreview.startsWith('<') || contentType.includes('text/html')) {
    return 'HTML';
  }
  if (snapshot.bodyPreview === 'null') {
    return 'JSON null (not an object)';
  }
  if (snapshot.bodyPreview.startsWith('{') || snapshot.bodyPreview.startsWith('[')) {
    return `JSON (${structureHint})`;
  }
  return 'non-JSON text';
}

/** Builds a diagnostic error message including HTTP status, content type, URL and body preview. */
export function describeUpstreamResponse(
  snapshot: UpstreamResponseSnapshot | null,
  expectation = 'expected a JSON object',
  context?: UpstreamResponseContext,
  structureHint: string = DEFAULT_STRUCTURE_HINT,
): string {
  if (!snapshot) {
    const tail = context
      ? ` (provider=${context.providerName ?? '-'}, model=${context.providerModel ?? '-'})`
      : '';
    return `Upstream response error: expected ${expectation}, but no upstream response was captured${tail}`;
  }

  const statusPart =
    snapshot.redirected && snapshot.redirectFirstStatus !== undefined
      ? `HTTP ${snapshot.redirectFirstStatus} (redirected to ${snapshot.finalUrl ?? 'unknown'}, final HTTP ${snapshot.status})`
      : `HTTP ${snapshot.status}`;
  const parts = [statusPart, `content-type=${snapshot.contentType || '(missing)'}`];
  if (snapshot.finalUrl) {
    parts.push(`URL=${snapshot.finalUrl}`);
  }
  if (context?.providerName || context?.providerModel) {
    parts.push(`provider=${context.providerName ?? '-'} model=${context.providerModel ?? '-'}`);
  }
  parts.push(
    `first ${UPSTREAM_BODY_PREVIEW_LIMIT} bytes=${snapshot.bodyPreview ? bodySnippet(snapshot.bodyPreview) : '(empty)'}`,
  );

  const bodyKind = describeBodyKind(snapshot, structureHint);
  const redirectNote =
    snapshot.redirected && snapshot.redirectFirstStatus === undefined
      ? ' (the request was redirected to this URL)'
      : '';
  return `Upstream response error: expected ${expectation}, got ${bodyKind}${redirectNote} (${parts.join(', ')})`;
}

export interface ReadUpstreamJsonOptions extends UpstreamResponseContext {
  expectation?: string;
  structureHint?: string;
}

const payloadSnapshots = new WeakMap<object, UpstreamResponseSnapshot>();

/**
 * Reads and parses an upstream JSON object, throwing a readable
 * {@link LlmUpstreamResponseError} for HTML, empty bodies, invalid JSON, `null`
 * or primitive payloads. The HTTP snapshot is retained for later shape errors.
 */
export async function readUpstreamJson<T>(
  response: Response,
  options: ReadUpstreamJsonOptions = { providerName: 'unknown' },
): Promise<T> {
  const status = typeof response.status === 'number' ? response.status : 0;
  const contentType = response.headers?.get?.('content-type') ?? '';
  const expectation = options.expectation ?? 'expected a JSON object';

  let bodyText = '';
  let readFailed = false;
  try {
    bodyText = await response.text();
  } catch {
    readFailed = true;
  }

  const snapshot: UpstreamResponseSnapshot = {
    status,
    contentType,
    bodyPreview: readFailed ? '' : bodySnippet(bodyText),
    ...(response.url ? { finalUrl: response.url } : {}),
    redirected: Boolean(response.redirected),
    bodySkipped: false,
  };

  if (readFailed || !bodyText.trim()) {
    throw new LlmUpstreamResponseError(
      describeUpstreamResponse(snapshot, expectation, options, options.structureHint),
      snapshot,
      options,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText) as unknown;
  } catch {
    throw new LlmUpstreamResponseError(
      describeUpstreamResponse(snapshot, expectation, options, options.structureHint),
      snapshot,
      options,
    );
  }

  if (parsed === null || typeof parsed !== 'object') {
    throw new LlmUpstreamResponseError(
      describeUpstreamResponse(
        snapshot,
        expectation,
        options,
        options.structureHint ?? 'it is not a JSON object',
      ),
      snapshot,
      options,
    );
  }

  payloadSnapshots.set(parsed, snapshot);
  return parsed as T;
}

/**
 * Creates a shape error carrying the same HTTP snapshot as the payload returned by
 * {@link readUpstreamJson}. Use this when JSON parsing succeeded but a required
 * nested field is missing.
 */
export function upstreamShapeError(
  payload: unknown,
  expectation: string,
  context: UpstreamResponseContext = {},
  structureHint?: string,
): LlmUpstreamResponseError {
  const snapshot =
    payload !== null && typeof payload === 'object'
      ? (payloadSnapshots.get(payload) ?? null)
      : null;
  return new LlmUpstreamResponseError(
    describeUpstreamResponse(snapshot, expectation, context, structureHint),
    snapshot,
    context,
  );
}

/**
 * Narrows to an upstream-response error, including one thrown by another copy of
 * omniweave loaded in the same process (recognized through
 * {@link isProviderError} and the stable `UPSTREAM_RESPONSE_INVALID` code).
 */
export function isUpstreamResponseError(error: unknown): error is LlmUpstreamResponseError {
  return isProviderError(error) && error.code === ErrorCode.UPSTREAM_RESPONSE_INVALID;
}
