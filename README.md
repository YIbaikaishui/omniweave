# omniweave

**Provider-agnostic media generation orchestration for TypeScript.** Weave image, video and speech providers into one reliable pipeline with fallback chains, async task polling, budget guardrails, usage accounting and readable upstream diagnostics.

[![npm version](https://img.shields.io/npm/v/omniweave.svg)](https://www.npmjs.com/package/omniweave)
[![CI](https://github.com/YIbaikaishui/omniweave/actions/workflows/ci.yml/badge.svg)](https://github.com/YIbaikaishui/omniweave/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Types: TypeScript](https://img.shields.io/badge/types-TypeScript-3178c6.svg)](https://www.typescriptlang.org/)

English · [简体中文](README.zh-CN.md)

---

## Why omniweave?

Media generation APIs are not chat completions. They are slow, asynchronous, priced per second or per image, and fail in very different ways: a 503 from one gateway, an HTML landing page at HTTP 200 from another, or a moderation block hidden inside a 200 JSON body.

omniweave gives you one small TypeScript layer for all of it:

- **Media-first task model** — images, videos (sync or async) and speech in one `AIProvider` contract: `process`, optional `queryStatus` and `cancel`.
- **Declarative fallback chains** — errors are `recoverable` or `terminal`; missing keys skip a binding; `maxAttempts` and `budgetPoints` stop runaway retries; every attempt records `tier` and `fallbackFrom`.
- **Async lifecycle runner** — `runTask()` handles submit → exponential-backoff polling → terminal state, with `AbortSignal` cancellation, timeout, remote cancel and progress updates.
- **Readable upstream diagnostics** — `readUpstreamJson` turns HTML 200 pages, empty bodies, `null` and `{}` into errors with status, content type, URL and the first 80 bytes.
- **Zero runtime dependencies** — the core is framework-agnostic and uses only `fetch`, `FormData` and `AbortController`. No NestJS or vendor SDK required.
- **Opt-in reliability extras** — a task the provider accepted and later failed can continue on the next tier (`failoverOnTaskFailure`), and a provider that keeps failing is skipped for a while across tasks (`cooldown`). Both are off by default; see [Reliability extras](#reliability-extras-off-by-default).
- **Batteries included, optional** — six adapters, environment credentials, JSON model catalog, testing doubles (`omniweave/testing`) and an optional NestJS adapter (`omniweave/nest`).

## Architecture

```mermaid
flowchart TB
  App["Your application"] --> Client["createClient() / runTask()"]
  Client --> Runner["runTask(): submit, poll, cancel, timeout"]
  Client --> Chain["ProviderChain: fallback + guardrails"]
  Runner --> Chain
  Chain --> Catalog["ModelCatalog: bindings, pricing, routing"]
  Chain --> Creds["CredentialProvider: explicit > custom > env > defaults"]
  Chain --> Usage["UsageRecorder + CostCalculator"]
  Chain --> Registry["ProviderRegistry + defineProvider()"]
  Registry --> Ark["Ark"]
  Registry --> Wanx["Wanx / DashScope"]
  Registry --> LB["LLMS.BEST (community)"]
  Registry --> Agnes["Agnes"]
  Registry --> SN["SenseNova"]
  Registry --> MM["MiniMax TTS"]
  Registry --> Custom["Your provider plugin"]
  Ark --> HTTP["HttpClient: timeout, retries, Retry-After, jitter"]
  Wanx --> HTTP
  LB --> HTTP
  Agnes --> HTTP
  SN --> HTTP
  MM --> HTTP
  HTTP --> Upstream[("Provider APIs")]
```

## Installation

```bash
npm install omniweave
```

Requires **Node.js 18.18 or newer**. The core has **zero runtime dependencies**. `@nestjs/common` is an optional peer dependency, needed only when importing `omniweave/nest`.

**Node-only:** the root entry imports `node:fs` statically (`src/core/model-catalog.ts`) to load catalog JSON files, so omniweave is meant for Node.js servers, workers and CLIs, not for browser or edge-runtime bundles. There is no browser build.

## 30-second quickstarts

### 1. Synchronous image generation

Set `ARK_API_KEY`, then:

```ts
import { ProviderTaskType, createClient } from 'omniweave';

const client = createClient({ builtins: ['ark'], defaultProvider: 'ark' });

const result = await client.process({
  id: 'image-1',
  type: ProviderTaskType.IMAGE_GENERATION,
  model: 'doubao-seedream-3-0-t2i-250415', // any Ark image model in your account
  input: {
    prompt: 'A ceramic coffee cup on a sunlit windowsill, product photography',
    size: '1024x1024',
  },
});

if (result.error) throw new Error(`${result.error.code}: ${result.error.message}`);
console.log(result.output?.images);
```

A complete runnable version is in [examples/quickstart-image.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/quickstart-image.ts).

### 2. Asynchronous video with a fallback chain and polling

Describe logical models, bindings and prices in a catalog. Set `LLMS_BEST_API_KEY` and `ARK_API_KEY`, then:

```ts
import { ProviderTaskType, createClient } from 'omniweave';

const client = createClient({
  builtins: ['llms-best', 'ark'],
  catalog: {
    models: [
      {
        id: 'seedance-2',
        cost: 12,
        resolution_options: [{ value: '720p', label: '720P', cost: 12 }],
        providerChain: [
          {
            providerName: 'llms-best',
            providerModel: 'seedance-2-pro-720p',
            taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
            priority: 1,
            enabled: true,
            supportedResolutions: ['720p'],
          },
          {
            providerName: 'ark',
            providerModel: 'doubao-seedance-2-0-260128',
            taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
            priority: 2,
            enabled: true,
            supportedResolutions: ['720p'],
          },
        ],
      },
    ],
  },
  usageRecorder: {
    record: (event) => console.log(event.status, event.provider, event.estimatedCost),
  },
});

const result = await client.run(
  {
    id: 'video-1',
    type: ProviderTaskType.VIDEO_GENERATION,
    model: 'seedance-2',
    input: { prompt: 'A paper boat drifting through a neon-lit canal', duration: 5, resolution: '720p' },
  },
  { pollIntervalMs: 3000, maxPollIntervalMs: 15000, timeoutMs: 10 * 60_000 },
);

if (result.status === 'SUCCEEDED') {
  console.log(result.providerTaskId, result.output?.video?.url);
  console.log(result.attempts.find((a) => a.fallbackFrom)?.fallbackFrom);
} else {
  console.error(result.status, result.error);
}
```

If the primary returns a recoverable error (for example HTTP 503), the chain automatically tries Ark, returns a prefixed `providerTaskId` (`ark:...`), and `runTask()` polls until completion. See [examples/quickstart-video-chain.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/quickstart-video-chain.ts) for a complete runnable version.

Prefer a JSON file? Use `new JsonModelCatalog('./models.json')` or pass `catalog: './models.json'` to `createClient()`. See [docs/configuration.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/configuration.md).

### Reliability extras (off by default)

Two optional behaviors cover failures that happen after the chain already returned. Both keep the public API compatible: `ProviderChain.process()` is unchanged and every new field is optional.

**Fail over a task that failed remotely.** A provider can accept a job and fail minutes later during polling. Set `failoverOnTaskFailure` so `runTask()` hands that definite `FAILED` result to `ProviderChain.failover()`, which continues at the next catalog tier with the same task id, budget and `maxAttempts`, and appends the second attempt to the ledger:

```ts
const result = await client.run(task, {
  pollIntervalMs: 3_000,
  failoverOnTaskFailure: true, // default false
  maxTaskFailovers: 1, // default 1; total task budget is shared
});
```

- Only `queryStatus()` returning `FAILED` triggers it. Submit errors, cancellation, timeouts and unknown states never do: the original job may still be running and billed.
- Canceling or timing out while the failover submits returns immediately and cancels the old task id; a backup id that arrives late is canceled once. Cancellation is best-effort, and an id that never arrives cannot be canceled.
- The failed tier's usage is recorded again as `status: 'failed'` with the same `providerTaskId`, so hosts can reconcile instead of double-billing.
- **Risk:** if the upstream already queued the failed job, a failover bills a second generation. Leave it off when that cost matters more than reliability, and read the [configuration notes](https://github.com/YIbaikaishui/omniweave/blob/main/docs/configuration.md#failover-after-a-remote-failed).

**Cool down a failing provider.** Give the chain a `cooldown` so a provider that keeps failing recoverably is skipped for later tasks instead of being hit first every time:

```ts
const chain = new ProviderChain({
  providers: registry,
  catalog,
  cooldown: { failureThreshold: 3, baseMs: 30_000, maxMs: 600_000 }, // off when omitted
});
```

Cooldown writes a `PROVIDER_COOLDOWN` attempt (recoverable, does not consume `maxAttempts`) and moves on. State is in-memory per `ProviderChain` instance: it does not span processes or hosts.

### 3. Run the offline mock example (no API keys)

```bash
npm run example:mock
```

`examples/mock-quickstart.ts` runs the full flow offline — primary 503 → backup accepted → polled → succeeded → usage recorded — using `createMockProvider` and `defineProvider`. Expected output includes:

```text
fallbackFrom=primary:PROVIDER_UNAVAILABLE
providerTaskId=backup:mock-job-42
usage.status=succeeded provider=backup estimatedCost=10
```

### 4. NestJS in four lines

```ts
import { Module } from '@nestjs/common';
import { JsonModelCatalog, ProviderChain, ProviderRegistry } from 'omniweave';
import { OmniweaveModule } from 'omniweave/nest';

const catalog = new JsonModelCatalog('./models.json');
const registry = ProviderRegistry.withBuiltins({ catalog });
const chain = new ProviderChain({ providers: registry, catalog });

@Module({
  imports: [OmniweaveModule.forRoot({ registry, chain, isGlobal: true })],
})
export class AppModule {}
```

Inject `OMNIWEAVE_PROVIDER_CHAIN` or `OMNIWEAVE_PROVIDER_REGISTRY` where needed. `forRootAsync()` is available, and the legacy token names (`PROVIDER_CONFIG_PORT`, `PROVIDER_MODEL_CONFIG_PORT`, `LLM_PROVIDER_CONFIG_PORT`, `AUDIO_MODEL_CONFIG_PORT`, `GENERATION_USAGE_RECORDER_PORT`) are exported for smooth migrations. Core modules never import `@nestjs/common`.

## Provider capability matrix

| Provider | Registry name | Image | Video | Speech | Sync / Async | `queryStatus` | `cancel` | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Ark** (Volcengine) | `ark` | Generate / edit | Text, first/last frame, reference, video-to-video | — | Image sync, video async | ✅ | ✅ | Parses content object/array and `output.video_url` |
| **Wanx** (DashScope) | `wanx` | Qwen/Z-Image sync, async images, Qwen edit & outpaint | Text, image, reference-to-video, video edit | — | Mixed | ✅ | ✅ | Route-specific endpoints; billing-safe edit duration |
| **LLMS.BEST** | `llms-best` | `gpt-image-*` | Seedance, Veo, FaceTalk | — | Image sync, video async | ✅ | — | Third-party aggregator; **community/experimental** |
| **Agnes** | `agnes` | Sync | Async | — | Mixed | ✅ | ✅ | Query errors propagate; never faked as `RUNNING` |
| **SenseNova** | `sensenova` | Sync | — | — | Sync only | Throws `UNSUPPORTED_OPERATION` | Returns `false` | Synchronous image provider |
| **MiniMax TTS** | `minimax` | — | — | T2A MP3 | Sync | — | — | Implements `AIProvider` for `TEXT_TO_SPEECH`; no streaming |

All adapters share the same error contract, retry policy and diagnostics. Full details and provider-specific options live in [docs/providers.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/providers.md).

## Configuration at a glance

```ts
import {
  JsonModelCatalog,
  ProviderCredentialResolver,
  createClient,
} from 'omniweave';

const client = createClient({
  credentials: new ProviderCredentialResolver({
    explicit: { ark: { apiKey: process.env.MY_ARK_KEY } }, // highest priority
  }),
  catalog: new JsonModelCatalog('./models.json'),
  builtins: ['ark', 'wanx', 'llms-best', 'agnes', 'sensenova', 'minimax'], // or false / a subset
  defaultProvider: 'ark', // used only when no catalog is supplied
  retry: { maxRetries: 3, baseDelay: 1000, maxDelay: 10000, jitter: 0.2 },
  timeoutMs: 30_000,
  usageRecorder: { record: (event) => console.log(event) },
});
```

- **Credentials priority:** explicit → custom resolvers → environment → built-in default base URL. Built-in env names: `ARK_*`, `BAILIAN_*` (Wanx), `LLMS_BEST_*`, `AGNES_*`, `SENSENOVA_*`, `MINIMAX_*`.
- **Direct mode:** omit `catalog` and set `defaultProvider` (or register exactly one provider) to call `task.model` directly.
- **Catalog mode:** bindings are filtered by task type, enabled flag, resolution tier, route mode (first/last frame → reference → first frame) and reference capability, then sorted by `priority`.
- **Task runner:** `runTask(source, task, { pollIntervalMs, maxPollIntervalMs, timeoutMs, signal, onUpdate })`.

Complete schema, env table and routing rules: [docs/configuration.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/configuration.md).

## Errors and recoverability

Every error has a stable `code`, an English `message` and `recoverability` (`recoverable | terminal`).

| Code | Recoverability | When |
| --- | --- | --- |
| `QUOTA_EXCEEDED` | recoverable | HTTP 429, rate limit, exhausted balance |
| `TIMEOUT` | recoverable | Request or task deadline exceeded |
| `MODEL_CHANNEL_UNAVAILABLE` | recoverable | Upstream has no available channel for the model |
| `PROVIDER_UNAVAILABLE` | recoverable | HTTP 5xx after retries |
| `NETWORK_ERROR` | recoverable | Connection/DNS/fetch failure |
| `CONTENT_REJECTED` | terminal | Moderation or safety block |
| `AUTHENTICATION_FAILED` / `PERMISSION_DENIED` | terminal | HTTP 401 / 403 |
| `MODEL_NOT_FOUND` | terminal | HTTP 404 or unknown model |
| `INVALID_INPUT` | terminal | HTTP 400/422 or invalid task options |
| `PROVIDER_CREDENTIAL_MISSING` | terminal (skipped as recoverable inside a chain) | No API key configured |
| `UPSTREAM_RESPONSE_INVALID` | terminal | HTML 200, empty body, `null`, invalid JSON or missing fields |
| `PROVIDER_INVALID_OUTPUT` | terminal | Success response without a usable media URL |
| `RETRY_LIMIT_EXCEEDED` / `TASK_BUDGET_EXCEEDED` | terminal | Chain guardrails |
| `PROVIDER_COOLDOWN` | recoverable | Optional cross-task cooldown skipped this binding |
| `FAILED_REASON` | inherits last cause | Multiple tiers failed; see `details.cause` |
| `NO_AVAILABLE_PROVIDER` | terminal | No matching enabled binding |

Retries apply only to 5xx, 408, 429, network errors and timeouts (plus explicit opt-ins such as LLMS.BEST channel-unavailable 400s). Other 4xx, malformed 2xx bodies and caller aborts are never retried. `Retry-After` and bounded jitter are supported.

Because every submission is a POST and each attempt is a real paid call, one task can be billed several times inside a 5xx or timeout window. Set `retry: { idempotentOnly: true }` in the client to send non-idempotent methods once: GET still retries, POST/PUT/PATCH failures whose outcome is unknown (5xx/408, timeout, network error) are marked `requestOutcomeUnknown` and stop provider chains from re-dispatching on another tier. Default is off — existing behavior does not change until you opt in. Without client idempotency keys an upstream that queues work and then answers 5xx cannot be fully protected; see the limitations in [docs/errors.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/errors.md#retry-policy).

Full tables, attempt ledger and usage event reference: [docs/errors.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/errors.md).

Errors thrown by a plugin that bundles its own copy of omniweave are still recognized: every `ProviderError` carries a process-wide brand, `isProviderError()` accepts a strict shape as a fallback, and `toProviderError()` rebuilds a local instance with the same code and `recoverability`. See [cross-copy errors](https://github.com/YIbaikaishui/omniweave/blob/main/docs/errors.md#errors-from-another-copy-of-omniweave).

## How it compares

|  | **omniweave** | **Vercel AI SDK** (`ai` 7.1.21) | **LiteLLM** (`litellm` 1.115.1) |
| --- | --- | --- | --- |
| Form factor | TypeScript library, zero runtime deps | TypeScript library | Python gateway/proxy |
| Media focus | Image, video and TTS with async task lifecycle | Video generation is marked experimental (`experimental_generateVideo`) | OpenAI-shaped endpoints incl. media |
| Multi-provider fallback | Built-in, in-process, per-task budgets & attempts ledger | `customProvider.fallbackProvider` is model-resolution fallback, not a per-task media chain | Router fallbacks after `num_retries`, capped by `max_fallbacks` (default 5; weighted peer failover is async-only) |
| Failover after a remotely failed task | Opt-in in `runTask` (default off), continues at the next tier | Not described in the video page read | Not described as post-accept polling failover; creates that may already exist are sent once instead (since v1.113.0; video creates since v1.116.0) |
| Cross-task provider cooldown | Opt-in, in-memory per process (default off) | Not described in the docs read | `allowed_fails` / `cooldown_time`; the routing page notes Redis for cooldown and usage tracking in production |
| Submit → poll → cancel | First-class (`runTask`) | Not standardized for media | Handled by gateway/async clients |
| Upstream diagnostics | HTML/empty/`null`/shape errors with status, content type, URL, 80-byte preview | Provider-specific errors | Logging/proxy layer |
| NestJS | Optional `omniweave/nest` adapter | Not built in | Separate process |
| Ecosystem & provider count | Focused (6 bundled + plugins) | Very large | Very large |

Vendor cells above only state what these pages said when read on 2026-12-28 (browser session plus Node `fetch`): [LiteLLM routing](https://docs.litellm.ai/docs/routing), [LiteLLM fallbacks](https://docs.litellm.ai/docs/proxy/reliability), [AI SDK video generation](https://ai-sdk.dev/docs/ai-sdk-core/video-generation), [AI SDK provider management](https://ai-sdk.dev/docs/ai-sdk-core/provider-management). Versions were checked against PyPI (`litellm` 1.115.1) and npm (`ai` 7.1.21). "Not described" means those pages do not document the behavior; it does not mean the tool lacks it.

### When to use it — and when not

**Good fit**

- NestJS or Node services that route one logical media model across several providers, with a per-task `budgetPoints` cap and a `usageRecorder` ledger.
- Queue workers that need submit → poll → cancel with typed terminal states instead of string parsing.
- Offline tests: deterministic provider and fetch doubles from `omniweave/testing`, no keys or network.

**Not a good fit**

- Text, chat and agent/tool streaming: use the [Vercel AI SDK](https://ai-sdk.dev/docs/ai-sdk-core/provider-management) and its language-model core.
- A shared, cross-language gateway with Redis-backed quotas and cooldowns: use [LiteLLM](https://docs.litellm.ai/docs/routing).
- A single vendor and no fallback: the vendor SDK is simpler; there is no chain to justify this abstraction.

Smallest runnable paths: [examples/mock-quickstart.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/mock-quickstart.ts) (fallback + polling + usage, no keys), [examples/failover-and-cooldown.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/failover-and-cooldown.ts) and [examples/custom-provider-budget-usage.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/custom-provider-budget-usage.ts) (hand-written provider, `budgetPoints`, `usageRecorder`).

## Examples and documentation

- [examples/mock-quickstart.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/mock-quickstart.ts) — offline fallback + polling + usage walkthrough
- [examples/quickstart-image.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/quickstart-image.ts) — real synchronous image generation
- [examples/quickstart-video-chain.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/quickstart-video-chain.ts) — real two-tier async video fallback chain
- [examples/failover-and-cooldown.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/failover-and-cooldown.ts) — offline walkthrough of remote-failure failover and cross-task cooldown
- [examples/custom-provider-budget-usage.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/custom-provider-budget-usage.ts) — hand-written provider with `budgetPoints` and `usageRecorder`
- [docs/providers.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/providers.md) — provider capabilities, options and caveats
- [docs/errors.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/errors.md) — error codes, retry rules, chain outcomes and usage events
- [docs/configuration.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/configuration.md) — credentials, catalog schema, routing, task runner and NestJS adapter
- [CHANGELOG.md](CHANGELOG.md) — release history
- [CONTRIBUTING.md](https://github.com/YIbaikaishui/omniweave/blob/main/CONTRIBUTING.md) — development workflow and guidelines
- [SECURITY.md](https://github.com/YIbaikaishui/omniweave/blob/main/SECURITY.md) — vulnerability reporting and remote asset safety notes

## Trademarks and disclaimers

omniweave is an independent open-source project and is not affiliated with, endorsed by or sponsored by any provider named in this repository. Ark, Doubao, Seedance, Wanx, Qwen, DashScope, MiniMax, SenseNova, Agnes, LLMS.BEST, Veo, Kling, HappyHorse, GPT-Image and all other product or model names are trademarks or registered trademarks of their respective owners. Provider names are used only to identify the adapters that integrate with those services.

The `llms-best` adapter targets a third-party aggregation/relay gateway and is marked community/experimental. Model identifiers and endpoint behavior can change upstream; always review the terms of the providers you use.

## License

[MIT](LICENSE) © omniweave contributors
