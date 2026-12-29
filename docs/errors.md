# Errors and recoverability

omniweave normalizes failures into a small, stable error contract so callers and fallback chains can make decisions without parsing vendor messages.

Every error carries:

- `code`: a stable `ErrorCode` string;
- `message`: an English, human-readable description (with optional `messageKey` for localization);
- `recoverability`: `"recoverable"` (another binding or a retry may succeed) or `"terminal"` (stop and surface the failure);
- optional `providerName`, `providerModel`, `providerTaskId`, `details`, `status`, `retryAfterMs`.

Provider `process()` methods return `{ error }`; `queryStatus()` methods throw `ProviderError` (or a subclass such as `LlmUpstreamResponseError`) so `runTask()` can react to `recoverability`.

## Error codes

| Code | Default recoverability | Typical cause |
| --- | --- | --- |
| `QUOTA_EXCEEDED` | recoverable | HTTP 429, rate limits, exhausted quota/balance |
| `CONTENT_REJECTED` | terminal | Moderation or safety rejection of input or output |
| `TIMEOUT` | recoverable | Request or task deadline exceeded |
| `MODEL_CHANNEL_UNAVAILABLE` | recoverable | Upstream reports no available channel for the model |
| `PROVIDER_UNAVAILABLE` | recoverable | HTTP 5xx from upstream after retries |
| `NETWORK_ERROR` | recoverable | DNS failure, refused/reset connection, fetch rejection |
| `PROVIDER_CREDENTIAL_MISSING` | terminal | No API key configured (the chain skips such bindings as a recoverable attempt) |
| `AUTHENTICATION_FAILED` | terminal | HTTP 401: invalid or expired key |
| `PERMISSION_DENIED` | terminal | HTTP 403: key lacks access |
| `MODEL_NOT_FOUND` | terminal | HTTP 404 or unknown model/endpoint |
| `INVALID_INPUT` | terminal | HTTP 400/422 or provider-side validation of the task input |
| `UNSUPPORTED_TASK` | terminal | Provider does not support the requested `ProviderTaskType` |
| `UNSUPPORTED_OPERATION` | terminal | e.g. `queryStatus` on SenseNova, or a provider without `queryStatus` |
| `HTTP_ERROR` | terminal | Other non-retryable 4xx responses |
| `CANCELLED` | terminal | Caller aborted via `AbortSignal` |
| `RETRY_LIMIT_EXCEEDED` | terminal | Chain guardrail: `maxAttempts` reached |
| `TASK_BUDGET_EXCEEDED` | terminal | Chain guardrail: `budgetPoints` would be exceeded |
| `PROVIDER_COOLDOWN` | recoverable | Optional cross-task cooldown skipped this binding (`retryAfterMs` carries the remainder) |
| `FAILED_REASON` | inherits last cause | Multiple chain tiers failed; original error is in `details.cause` |
| `NO_AVAILABLE_PROVIDER` | terminal | Catalog has no matching enabled binding, or direct mode cannot pick a provider |
| `PROVIDER_NOT_REGISTERED` | recovered as recoverable inside a chain | A binding names a provider that is not registered |
| `UPSTREAM_RESPONSE_INVALID` | terminal | 2xx body is HTML, empty, `null`, non-JSON or missing required fields |
| `PROVIDER_INVALID_OUTPUT` | terminal | Provider reported success but returned no usable media URL |
| `REMOTE_FILE_ERROR` | terminal | Remote reference asset failed protocol/host/size validation or download |
| `ARK_ERROR`, `WANX_ERROR`, `LLMS_BEST_ERROR`, `AGNES_ERROR`, `SENSENOVA_ERROR`, `MINIMAX_ERROR`, `PROVIDER_ERROR` | terminal | Provider-specific failure without a more specific classification |

`ErrorCode`, `ProviderError`, `isProviderError`, `classifyUpstreamMessage`, `errorFromHttpStatus`, `toProviderError` and `upstreamFailure` are exported from `omniweave`.

### Errors from another copy of omniweave

An app can end up with more than one copy of omniweave in memory: the ESM and CJS builds, the root and `omniweave/testing` entries (both are bundled separately), or a duplicated install pulled in by a plugin. A `ProviderError` thrown by one copy is not `instanceof` the class of another, so plain `instanceof` checks used to turn a recoverable error into `PROVIDER_ERROR` / `terminal` and stop the fallback chain at tier 1.

Every `ProviderError` now carries a non-enumerable brand (`Symbol.for('omniweave.ProviderError')`), and:

- `isProviderError(value)` recognizes branded errors from any copy. For unbranded errors it falls back to a strict shape check: `name` is `ProviderError` or `LlmUpstreamResponseError`, `code` is a non-empty string, `message` is a string and `recoverability` is exactly `recoverable` or `terminal`. An incomplete look-alike such as `{ name: 'ProviderError' }` is not recognized and still becomes `PROVIDER_ERROR`.
- `toProviderError()` rebuilds a local `ProviderError` from a foreign one and copies `code`, `message`, `recoverability`, `providerName`, `providerModel`, `providerTaskId`, `details`, `status`, `retryAfterMs` and `messageKey`. The explicit `recoverability` is kept; it is never recomputed from the code.
- `HttpClient` and the bundled providers use `isProviderError()` / `toProviderError()` instead of bare `instanceof`, so retry and fallback decisions survive a mixed install, and callers always receive an error from their own copy.
- `isUpstreamResponseError()` matches a foreign upstream-shape error through the same brand plus `code === "UPSTREAM_RESPONSE_INVALID"`. If the match came from the shape fallback rather than the brand, only `code` and the inherited `ProviderError` fields are guaranteed; `snapshot`, `context`, `contentType` and `bodyPreview` may be absent.

The brand is preferred; the shape check exists only so objects built by older versions (or by hand) are still understood. `value instanceof ProviderError` in userland code remains false across copies; use `isProviderError()` or `toProviderError()` when a plugin's errors must be recognized by a host with another copy.

## HTTP mapping

`HttpClient` maps non-2xx responses after extracting the upstream message (`error.message`, `message`, `reason` or `msg`):

| Upstream response | Result |
| --- | --- |
| Message matches moderation/safety terms | `CONTENT_REJECTED` (terminal), any status |
| Message matches `No available channel for model` | `MODEL_CHANNEL_UNAVAILABLE` (recoverable), any status |
| Message matches quota/rate-limit terms | `QUOTA_EXCEEDED` (recoverable), any status |
| Message matches timeout terms | `TIMEOUT` (recoverable), any status |
| 400 / 422 | `INVALID_INPUT` (terminal) |
| 401 | `AUTHENTICATION_FAILED` (terminal) |
| 403 | `PERMISSION_DENIED` (terminal) |
| 404 | `MODEL_NOT_FOUND` (terminal) |
| 408 / 504 / 524 | `TIMEOUT` (recoverable) |
| 429 | `QUOTA_EXCEEDED` (recoverable) |
| 5xx | `PROVIDER_UNAVAILABLE` (recoverable) |
| Other 4xx | `HTTP_ERROR` (terminal) |
| 2xx with HTML, empty, `null`, invalid JSON or a primitive | `UPSTREAM_RESPONSE_INVALID` (terminal), never retried |

Every bundled provider is tested against the same ten input classes: 400, 401, 403, 404, 429, 500, 503, timeout, content moderation and an HTML 200 page. See `tests/provider-error-cases.ts`.

## Retry policy

`HttpClient` (used by every bundled provider) retries only transient failures:

- **Retried:** HTTP 5xx, 408, 429, `TIMEOUT`, `NETWORK_ERROR`, and errors explicitly opted in by a request's `retryOn` predicate (LLMS.BEST uses this for 400 `No available channel for model` responses).
- **Not retried:** other 4xx responses, `CANCELLED`, and `LlmUpstreamResponseError` / `UPSTREAM_RESPONSE_INVALID` shape errors.
- **Backoff:** `min(baseDelay * factor^attempt, maxDelay)` with bounded multiplicative jitter; defaults are `maxRetries: 3`, `baseDelay: 1000`, `maxDelay: 10000`, `factor: 2`, `jitter: 0.2`.
- **Retry-After:** numeric seconds and HTTP-date values are honored; the server delay replaces computed backoff for that attempt.
- **Timeouts:** each attempt uses an `AbortController` timer; an aborted caller signal stops immediately and is not retried.
- **Opt-out:** pass `retry: { maxRetries: 0 }` to disable retries, or inject `sleep` in tests.
- **Method dimension (opt-in):** `retry: { idempotentOnly: true }` retries only idempotent methods (`GET`, `HEAD`, `OPTIONS`, `DELETE`) by the default rules. Non-idempotent submissions (`POST`, `PUT`, `PATCH`) are sent once, because a 5xx/408, `TIMEOUT` or `NETWORK_ERROR` may already have been accepted upstream. A `retryOn` predicate can still opt an explicit rejection in (for example the LLMS.BEST channel-unavailable 400).
- **Outcome-unknown marker:** in the same mode, a failed non-idempotent request whose outcome is unknown (`TIMEOUT`, `NETWORK_ERROR`, HTTP 5xx/408) is thrown with `details.requestOutcomeUnknown: true`; code, message, status and recoverability are preserved. `ProviderChain` stops at that tier and records one `failed` usage event instead of re-dispatching on the next provider. This is off by default: omitting the option or setting `idempotentOnly: false` keeps the original retry and failover behavior.

Limitation: an upstream that queues a job and *still* answers 5xx/408 (or times out after accepting it) cannot be fully protected without a client idempotency key. `idempotentOnly` stops the library from adding more duplicate submissions and from failing over to another tier, but it cannot revoke a submission the provider already accepted.

## Upstream response diagnostics

OpenAI-compatible gateways frequently answer misconfigured requests with an HTML landing page, an empty body or `null` at HTTP 200. Instead of crashing on `Cannot read properties of undefined`, `readUpstreamJson` throws `LlmUpstreamResponseError` with:

- the HTTP status, content type, final URL and redirect status;
- the first 80 bytes of the body, whitespace-normalized;
- provider and model context.

```text
Upstream response error: expected JSON, got HTML (HTTP 200, content-type=text/html; charset=utf-8, URL=https://gateway.example/, provider=llms-best model=..., first 80 bytes=<!doctype html> ...)
```

When the body is valid JSON but a nested field is missing, `upstreamShapeError(payload, expectation, context, hint)` reuses the same snapshot so the error still contains the HTTP context.

`LlmUpstreamResponseError` extends `ProviderError` and uses code `UPSTREAM_RESPONSE_INVALID` with `recoverability: "terminal"`. Exports: `LlmUpstreamResponseError`, `readUpstreamJson`, `upstreamShapeError`, `describeUpstreamResponse`, `bodySnippet`, `isUpstreamResponseError`, `UPSTREAM_BODY_PREVIEW_LIMIT`.

## ProviderChain outcomes and guardrails

`ProviderChain.process(task, { maxAttempts, budgetPoints, signal })` tries enabled catalog bindings in priority order for the task's logical model only (it never switches to a different logical model or `fallbackModels`).

| Situation | Result |
| --- | --- |
| Binding has no API key | Recorded as failed with `PROVIDER_CREDENTIAL_MISSING`; chain continues. Skips do not count toward `maxAttempts`. |
| Provider returns `recoverable` error | Recorded as failed; chain continues to the next binding. Failed attempts do not consume budget. |
| Provider fails a non-idempotent submission with `details.requestOutcomeUnknown` | Recorded as failed with a single `failed` usage event; the chain stops and does not call the next tier, because the original job may still be running and billing. |
| Provider returns `terminal` error | Chain stops and returns that error; usage event `failed` is recorded. |
| Next real call would exceed `maxAttempts` (or explicit `maxAttempts <= 0`) | `RETRY_LIMIT_EXCEEDED` (terminal); no further provider is called. |
| Next attempt estimate would exceed `budgetPoints` | `TASK_BUDGET_EXCEEDED` (terminal); no provider is called. |
| Provider accepts asynchronously | `providerTaskId` is returned as `provider:remoteId`; usage event `accepted` is recorded. |
| Synchronous success | Output returned with video metadata (`providerName`, `providerTaskId: null`); usage event `succeeded` is recorded. |
| Several tiers fail | `FAILED_REASON` with `details.cause` (last error) and `details.attempts`; recoverability mirrors the last cause. |
| Exactly one tier failed | The original error code is preserved. |
| No matching binding (when a catalog is configured) | `NO_AVAILABLE_PROVIDER` (terminal). |
| Unregistered provider in a binding | Recorded as failed; chain continues to the next binding. |
| Provider cooling down (opt-in) | Recorded as failed with `PROVIDER_COOLDOWN`; chain continues. Skips consume neither `maxAttempts` nor budget. |
| Remote task reported `FAILED` and failover is enabled | `ProviderChain.failover` records a `failed` usage event for the accepted tier and continues at the next tier; the result's `attempts` is the merged ledger. |

Each attempt entry contains `logicalModel`, `providerName`, `providerModel`, `status` (`failed`, `accepted`, `succeeded`), `tier` (1-based channel ordinal, including skipped bindings), `code`, `message`, `providerTaskId`, `recoverability` and `fallbackFrom` (`providerName`, `providerModel`, `code`, `reason` from the previous failed tier, or `null` for tier 1).

### Usage events

When `usageRecorder` is supplied, the chain calls `record(event)` and swallows recorder exceptions:

```ts
interface UsageEvent {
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
  estimated: true;
  status: 'accepted' | 'succeeded' | 'failed';
  providerTaskId?: string;
  meta?: Record<string, unknown>;
}
```

`unitPrice` comes from the catalog: resolution option cost, then model cost, then `getModelCost`, then `0`. The default cost calculator multiplies by `n` and by `ceil(duration / 5)` when `duration > 5`; pass `costCalculator` to the chain to change the formula. Host attribution (`userId`, `tenantId`, etc.) travels in `task.meta` and is copied to `event.meta`.

`accepted` events are recorded when an asynchronous task is submitted. Hosts that settle usage after polling can record a terminal `succeeded` event once `runTask()` completes; see `examples/mock-quickstart.ts`.

`providerTaskId` is present on `accepted` events and on the `failed` event written by a failover. Recording both under the same remote task id lets a host close the original row instead of counting a failed generation and its replacement as two separate charges.

## Task runner terminal errors

`runTask()` wraps submissions and polling:

- returned `error` → `status: "FAILED"` with the same error;
- thrown `ProviderError` during polling → retried while `recoverability === "recoverable"`, otherwise `FAILED`;
- `AbortSignal` → best-effort `cancel()`, `status: "CANCELED"`, error code `CANCELLED`;
- `timeoutMs` → best-effort `cancel()`, `status: "TIMED_OUT"`, error code `TIMEOUT`;
- accepted task without `queryStatus` support → `UNSUPPORTED_OPERATION`;
- `queryStatus()` returns `FAILED` while `failoverOnTaskFailure` is on → `source.failover` runs once (up to `maxTaskFailovers`) and polling continues on the new task id. Submit errors, cancellation, timeouts and unknown states never trigger a failover;
- canceled/timed out while the failover is submitting → the old task id is canceled and a backup id that arrives late is canceled once; no additional failover is attempted. Cancellation is best-effort (a provider may be unable to revoke work, and an id that never arrives cannot be canceled);
- `chain.failover()` without `priorAttempts` where the provider name appears more than once in the chain, or with `budgetPoints` but no ledger → `INVALID_INPUT`, no provider call, so no tier is guessed and no budget is reset.

Errors thrown by an injected `sleep` function propagate to the caller unless the task was actually aborted or timed out; only abort-time rejections are converted into `CANCELED` / `TIMED_OUT`.

## Related

- [Providers](providers.md)
- [Configuration](configuration.md)
- [README](../README.md)
