# Configuration

omniweave works out of the box with environment variables and no catalog (direct-provider mode). Add a model catalog when you need logical models, fallback bindings, resolution pricing or route-specific provider models.

## Credentials

### Environment variables

`EnvCredentialProvider` is the default credential source. Built-in names:

| Provider | API key env | Base URL env | Default base URL |
| --- | --- | --- | --- |
| `ark` | `ARK_API_KEY` | `ARK_BASE_URL` | `https://ark.cn-beijing.volces.com/api/v3` |
| `wanx` | `BAILIAN_API_KEY` | `BAILIAN_BASE_URL` | `https://dashscope.aliyuncs.com/api/v1` |
| `llms-best` | `LLMS_BEST_API_KEY` | `LLMS_BEST_BASE_URL` | `https://api.llms.best/v1` |
| `agnes` | `AGNES_API_KEY` | `AGNES_BASE_URL` | `https://apihub.agnes-ai.com/v1` |
| `sensenova` | `SENSENOVA_API_KEY` | `SENSENOVA_BASE_URL` | `https://token.sensenova.cn/v1` |
| `minimax` | `MINIMAX_API_KEY` | `MINIMAX_BASE_URL` | `https://api.minimax.chat/v1` |

Unknown providers fall back to `<UPPER_SNAKE_NAME>_API_KEY` with an empty default base URL.

```ts
import { EnvCredentialProvider } from 'omniweave';

const credentials = new EnvCredentialProvider({
  defaults: {
    ark: { apiKeyEnv: 'MY_ARK_KEY', baseUrlEnv: 'MY_ARK_URL', defaultBaseUrl: 'https://ark.example/v3' },
  },
});
```

### Layered resolution

`ProviderCredentialResolver` resolves each field independently with this priority (highest first):

1. explicit credentials (`explicit` map or `getExplicit(name)`);
2. custom `providers`, in order;
3. environment variables (`EnvCredentialProvider`);
4. built-in default base URL.

```ts
import { ProviderCredentialResolver } from 'omniweave';

const credentials = new ProviderCredentialResolver({
  env: process.env,
  explicit: {
    ark: { apiKey: process.env.ARK_KEY_FROM_VAULT },
  },
  providers: [mySecretManagerResolver],
});
```

Throwing custom resolvers are caught and treated as empty. `hasCredentials(name)` returns `true` when the resolved API key is non-empty.

## Model catalog

`JsonModelCatalog` accepts a config object, an array of model definitions, or a JSON file path. `createClient`/`defineConfig` also accept any of these via `catalog` and convert plain input into a `JsonModelCatalog`; existing `ModelCatalog` implementations pass through untouched.

```ts
import { JsonModelCatalog } from 'omniweave';

const catalog = new JsonModelCatalog('./models.json', { defaultTimeoutMs: 30_000 });
```

### Config shape

```json
{
  "defaultTimeoutMs": 30000,
  "models": [
    {
      "id": "seedance-2",
      "name": "Seedance 2.0",
      "cost": 12,
      "resolution_options": [
        { "value": "480p", "label": "480P", "cost": 8, "provider_model": "seedance-2-cheap-480p" },
        { "value": "720p", "label": "720P", "cost": 12, "provider_model": "seedance-2-pro-720p" },
        { "value": "1080p", "label": "1080P", "cost": 16, "provider_model": "seedance-2-1080p" }
      ],
      "providerChain": [
        {
          "providerName": "llms-best",
          "providerModel": "seedance-2-pro-720p",
          "taskTypes": ["VIDEO_GENERATION", "IMAGE_TO_VIDEO"],
          "routeMode": "text-to-video",
          "priority": 1,
          "enabled": true,
          "supportedResolutions": ["720p"],
          "resolutionProviderModels": {
            "480p": "seedance-2-cheap-480p",
            "720p": "seedance-2-pro-720p",
            "1080p": "seedance-2-1080p"
          },
          "supportsReferenceVideo": true,
          "supportsReferenceAudio": true
        },
        {
          "providerName": "ark",
          "providerModel": "doubao-seedance-backup",
          "taskTypes": ["VIDEO_GENERATION", "IMAGE_TO_VIDEO"],
          "priority": 2,
          "enabled": true,
          "supportedResolutions": ["720p", "1080p"]
        }
      ]
    }
  ]
}
```

### Model fields

| Field | Description |
| --- | --- |
| `id` | Logical model id used in `task.model` |
| `name` | Optional display name |
| `cost` | Base unit price used when no resolution option matches |
| `resolution_options[]` | `{ value, label, cost, provider_model?, quality_tier?, speed_tier? }`. `value` is matched case-insensitively (`720P` = `720p`). |
| `resolutions[]` | Optional list of tiers used as a display/size fallback |
| `providerChain[]` | Ordered bindings (sorted by ascending `priority`) |
| `variants[]` | Optional route-specific sub-models; expanded into both parent bindings and individual models keyed by variant `id` |
| `fallbackModels[]` | Informational only; the chain never switches logical models automatically |

### Binding fields

| Field | Description |
| --- | --- |
| `providerName` | Registered provider name (`ark`, `wanx`, `llms-best`, `agnes`, `sensenova`, `minimax`, plugin name) |
| `providerModel` | Model sent to the provider unless overridden by a resolution mapping |
| `taskTypes[]` | `IMAGE_GENERATION`, `IMAGE_TO_IMAGE`, `VIDEO_GENERATION`, `IMAGE_TO_VIDEO`, `VIDEO_TO_VIDEO` |
| `routeMode` | Optional selector: `text-to-video`, `first-frame-image-to-video`, `first-last-frame-image-to-video`, `reference-to-video`, `video-edit` |
| `priority` | Lower numbers run first |
| `enabled` | Disabled bindings are ignored |
| `supportedResolutions[]` | Case-insensitive tier allow-list; empty/omitted means any tier |
| `resolutionProviderModels` | Map of tier to concrete provider model; takes precedence over `providerModel` |
| `supportsReferenceVideo` | Set `false` to exclude the binding when `videoUrl` is present |
| `supportsReferenceAudio` | Set `false` to exclude the binding when `audioUrl` or FaceTalk `audioId` / `voiceEngineId` is present |

### Routing rules

For `VIDEO_GENERATION`, the required route mode is `text-to-video`.

For `VIDEO_TO_VIDEO`, the required route mode is `video-edit` when `sourceVideoUrl` is present; otherwise no route matches.

For `IMAGE_TO_VIDEO`, route resolution has this precedence:

1. `first-last-frame-image-to-video` when both `imageUrl` and `lastFrameUrl` are set;
2. `reference-to-video` when any reference signal exists: `imageUrls`, `videoUrl`, `audioUrl`, or FaceTalk `audioId` / `voiceEngineId` in `providerOptions.llmsBest`;
3. `first-frame-image-to-video` when only `imageUrl` is set.

Bindings without `routeMode` match any route. Bindings with a `routeMode` that does not match the resolved route are skipped. Image tasks and `TEXT_TO_SPEECH` bindings only match on `taskTypes`.

### Variants

A variant behaves like a model with its own `id`, `cost`, `type`, `routeMode`, `taskTypes`, `providerChain`, `resolutions` and `resolution_options`. When the parent has no `providerChain`, its bindings are the concatenation of all variant chains; each binding inherits missing `taskTypes` and `routeMode` from its variant.

```json
{
  "id": "wan-unified",
  "cost": 10,
  "variants": [
    {
      "id": "wan-unified-t2v",
      "routeMode": "text-to-video",
      "taskTypes": ["VIDEO_GENERATION"],
      "providerChain": [{ "providerName": "wanx", "providerModel": "wan-t2v", "priority": 1, "enabled": true }]
    },
    {
      "id": "wan-unified-i2v",
      "routeMode": "first-frame-image-to-video",
      "taskTypes": ["IMAGE_TO_VIDEO"],
      "providerChain": [{ "providerName": "wanx", "providerModel": "wan-i2v", "priority": 1, "enabled": true }]
    }
  ]
}
```

## Direct-provider mode

When no catalog is supplied, the chain skips binding lookup and calls a single provider with `providerModel = task.model`:

- `defaultProvider` selects the provider;
- if omitted and the provider collection contains exactly one provider, that provider is used;
- otherwise the chain returns `NO_AVAILABLE_PROVIDER`.

```ts
import { ProviderChain, createClient } from 'omniweave';

const client = createClient({
  builtins: ['ark'],
  defaultProvider: 'ark',
});
```

A catalog with zero matching bindings returns `NO_AVAILABLE_PROVIDER`; it does not silently fall back to direct mode. Omit `catalog` to use direct mode.

## Runtime options

`defineConfig()` / `createClient()` accept:

| Option | Description |
| --- | --- |
| `credentials` | Credential provider; defaults to `EnvCredentialProvider` |
| `catalog` | `ModelCatalog`, config object, model array or JSON file path |
| `env` | Environment map used by the default credential provider and Wanx model env defaults |
| `fetch` | Injectable `fetch` implementation (defaults to `globalThis.fetch`) |
| `retry` | Default retry overrides applied to every provider request |
| `retry.idempotentOnly` | When `true`, retry only idempotent methods (GET/HEAD/OPTIONS/DELETE) and stop cross-provider re-dispatch on outcome-unknown submissions; default `false` |
| `sleep` | Injectable sleep function for backoff |
| `timeoutMs` | Default per-request timeout. Precedence: provider `timeoutMs` option → `catalog.getDefaultTimeout()` → 30 s |
| `logger` | Optional `{ debug?, info?, warn?, error? }` sink; silent by default |
| `providers` | Extra pre-built provider instances keyed by name |
| `plugins` | Provider plugins created with `defineProvider()` |
| `builtins` | Default all six bundled providers. Pass `false` or a list such as `['ark', 'minimax']` |
| `usageRecorder` | `{ record(event) }` sink; exceptions are swallowed |
| `costCalculator` | `(input) => number`; defaults to `unitPrice × n × ceil(duration / 5)` when duration > 5 |
| `defaultProvider` | Provider used in direct-provider mode |

`createClient()` returns `{ config, registry, chain, process, queryStatus, cancel, run }`.

### Provider timeouts

Long-running media submissions default to 120 seconds in the providers that specify `requestTimeoutMs` (Ark video creation, Wanx image requests, LLMS.BEST, Agnes, SenseNova). Other requests use the shared default timeout. Override per provider:

```ts
const registry = ProviderRegistry.withBuiltins({
  timeoutMs: 20_000,
  retry: { maxRetries: 2, baseDelay: 250, maxDelay: 2_000, jitter: 0.1 },
});
```

### ProviderChain options

```ts
const chain = new ProviderChain({
  providers: registry,          // ProviderRegistry, resolver, name→provider map, array or single provider
  credentials,                  // optional CredentialProvider
  catalog,                      // optional ModelCatalog
  usageRecorder,                // optional
  costCalculator,               // optional
  defaultProvider,              // optional direct-mode provider
  cooldown, // optional cross-task cooldown, off by default
});
```

`chain.process(task, { maxAttempts, budgetPoints, signal })` returns `{ output?, providerTaskId?, error?, attempts }`.

`chain.queryStatus('provider:remoteId', task)` and `chain.cancel('provider:remoteId', task)` unpack prefixed task ids automatically.

### Failover after a remote FAILED

`chain.failover(providerTaskId, task, { priorAttempts, failure, maxAttempts, budgetPoints, signal })` continues a task after the provider accepted it and later reported `FAILED` during polling. It re-resolves the catalog bindings, skips the tier that accepted the task and everything before it, and appends new attempts with the next `tier`.

- Pass the `attempts` from the original `process()` call as `priorAttempts`. Failover reuses them to locate the failed tier, keep tier numbering, and restore the budget already consumed by the accepted tier.
- Without `priorAttempts` the failed binding is located by provider name, which is only accepted when that name appears exactly once in the resolved chain. Duplicate bindings (same provider with several models/routes) return `INVALID_INPUT` instead of guessing a tier, and passing `budgetPoints` without the ledger also returns `INVALID_INPUT` because the accepted tier's spend is unknown.
- `maxAttempts` and `budgetPoints` are totals for the whole task, not per call. A primary that consumed the budget blocks the backup exactly as it would inside one `process()` call.
- The original accepted attempt stays `accepted` in the ledger; the new attempt's `fallbackFrom` points at it with the remote error code.
- Usage: the accepted event is followed by a `failed` event carrying the same `providerTaskId`, then the new tier's events. Hosts that settle per remote task id can close the failed row instead of billing it as a success.
- With no next tier, the remote failure is returned directly (wrapped in `FAILED_REASON` when the task already had more than one attempt).

`runTask(..., { failoverOnTaskFailure: true })` calls this for you on a definite `queryStatus() === 'FAILED'`. Submit errors, cancellation, timeouts and unknown states never fail over, because the original job may still be running. `maxTaskFailovers` defaults to `1`.

**Risk:** if the upstream provider keeps running (or already queued) the job it reported as failed, failing over bills a second generation. Keep automatic failover off when predictable cost matters more than resilience.

### Cross-task provider cooldown

```ts
const chain = new ProviderChain({
  providers: registry,
  catalog,
  cooldown: {
    failureThreshold: 3, // consecutive recoverable failures (default 3)
    baseMs: 30_000, // first window (default 30 s)
    maxMs: 600_000, // window cap (default 10 min)
    factor: 2, // exponential multiplier (default 2)
    now: Date.now, // injectable clock for tests
  },
});
```

- Only recoverable `process()` failures count. Terminal failures (moderation, bad credentials, invalid input) never cool a provider down.
- A successful call or acceptance clears the provider's streak and any active cooldown.
- While cooling down, the binding is recorded as failed with `PROVIDER_COOLDOWN` (`recoverable`, with `retryAfterMs`) and the chain continues to the next tier. Like missing-credential skips, cooldown skips consume neither `maxAttempts` nor budget.
- State is in-memory per `ProviderChain` instance. Multiple processes, worker threads or hosts do not share it; give each process its own chain or accept independent cooldowns.

## Task runner

```ts
import { runTask } from 'omniweave';

const result = await runTask(chain, task, {
  pollIntervalMs: 1_000,       // default 1000
  maxPollIntervalMs: 15_000,   // default 15000; interval doubles after each poll
  timeoutMs: 600_000,          // default 10 minutes; 0 or Infinity disables
  signal: abortController.signal,
  onUpdate: (update) => {},    // optional observer; exceptions are ignored
  failoverOnTaskFailure: false, // default; opt in to retry a remote FAILED on the next tier
  maxTaskFailovers: 1, // default
});
```

`runTask` accepts a provider, a chain or any `{ process, queryStatus?, cancel?, failover? }` object. `result.status` is `SUCCEEDED | FAILED | CANCELED | TIMED_OUT` with `providerTaskId`, `output`, `error`, `attempts` (when present) and `pollCount`. Options also support injectable `sleep`, `now`, `queryStatus` and `cancel`.

When you call `chain.failover()` yourself, always pass the `attempts` from the original `process()` result, plus the same `budgetPoints` / `maxAttempts` the task was started with. A direct call without that ledger can only resume by a unique provider name; ambiguous bindings and budget-aware failover are refused with `INVALID_INPUT` rather than guessed.

On a failover, `attempts` is replaced by the chain's merged ledger, the poll interval resets to its initial value, and the original `timeoutMs` and `signal` keep applying. Progress observers see an extra `failover` phase before the new `accepted` phase.

If the caller cancels or the deadline expires while the failover is submitting, `runTask()` returns `CANCELED` / `TIMED_OUT` immediately and cancels the old task id. A backup that accepts afterwards (late resolution) has its id canceled too, once, when it arrives; no further failover is attempted. Cancellation is best-effort: a provider that cannot revoke work may still run and bill it, and a backup that never returns an id cannot be canceled at all.

## NestJS adapter

Install `@nestjs/common` in your application (it is an optional peer dependency). Build the registry and chain yourself, then expose them through the module:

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

Inject `OMNIWEAVE_PROVIDER_CHAIN`, `OMNIWEAVE_PROVIDER_REGISTRY` or `OMNIWEAVE_OPTIONS`. `OmniweaveModule.forRootAsync({ imports, inject, useFactory, isGlobal })` resolves the same options asynchronously. `omniweave/nest` also exports legacy-compatible tokens (`PROVIDER_CONFIG_PORT`, `PROVIDER_MODEL_CONFIG_PORT`, `LLM_PROVIDER_CONFIG_PORT`, `AUDIO_MODEL_CONFIG_PORT`, `GENERATION_USAGE_RECORDER_PORT`) so existing hosts can keep `useExisting` bindings while migrating.

## Related

- [Providers](providers.md)
- [Errors and recoverability](errors.md)
- [README](../README.md)
