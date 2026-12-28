# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-28

### Added

- Cross-copy `ProviderError` recognition. Every `ProviderError` now carries a non-enumerable process-wide brand (`Symbol.for('omniweave.ProviderError')`), and the new `isProviderError()` recognizes errors thrown by another copy of omniweave (ESM vs CJS, `omniweave` vs `omniweave/testing`, duplicate installs) through that brand plus a strict shape fallback; an incomplete look-alike is still rejected. Without it, a recoverable error from another copy became `PROVIDER_ERROR` / `terminal` and the fallback chain stopped at tier 1.
- `failoverOnTaskFailure` and `maxTaskFailovers` on `runTask()` / `client.run()`: when a provider accepts a task and then reports `FAILED` during polling, the task continues at the next catalog tier under the same `timeoutMs`, budget and attempt limit. Off by default; only a definite `queryStatus() === 'FAILED'` qualifies. `ProviderChain.failover()` exposes the same behavior directly.
- `PROVIDER_COOLDOWN` error code (recoverable) and the `cooldown` option on `ProviderChain`: after consecutive recoverable provider failures, later tasks skip that binding for an exponentially growing window. Off by default, in-memory per chain instance.
- `UsageEvent.providerTaskId` (optional) on accepted events and on the failed event written when a task is failed over, so hosts can reconcile both generations.
- `examples/failover-and-cooldown.ts` offline walkthrough.
- `examples/custom-provider-budget-usage.ts`: a hand-written provider with `budgetPoints` and `usageRecorder`, offline.
- README (English and Chinese): "when to use it — and when not" lists, a comparison table that names the versions and pages read, a Node-only note (the root entry imports `node:fs`), and GitHub links for files that the npm package does not include.

### Changed

- `toProviderError()` rebuilds a local `ProviderError` from a foreign copy, copying `code`, `message`, `recoverability`, `providerName`, `providerModel`, `providerTaskId`, `details`, `status`, `retryAfterMs`, `messageKey` and `cause`. The explicit `recoverability` is preserved instead of being recomputed from the code.
- `HttpClient`, the LLMS.BEST adapter and `isUpstreamResponseError()` use `isProviderError()` instead of bare `instanceof`, so retries, failover and upstream-shape detection keep working across copies.
- Additive API changes only: `RunTaskOptions` gains `failoverOnTaskFailure`, `maxTaskFailovers`, `maxAttempts` and `budgetPoints`; `RunTaskPhase` gains `failover`; `ProviderChainOptions` gains `cooldown`; `UsageEvent` gains optional `providerTaskId`. `ProviderChain.process()` is unchanged.
- `runTask()` now forwards its `maxAttempts` / `budgetPoints` options to `source.process`. Previously those two options were accepted but ignored when calling `runTask(chain, ...)` directly; omit them for the previous behavior.
- `runTask()` phase observers may now see a `failover` update between `polling` and `accepted`. Exhaustive switches over `RunTaskPhase` need a new case.
- README and docs links to `examples/`, `docs/`, `CONTRIBUTING.md` and `SECURITY.md` now point to GitHub, because `package.json#files` does not publish those paths to npm.

### Fixed

- Cancel/timeout during a failover: `runTask()` still returns immediately, and a backup task id that resolves late is now canceled (once) instead of being left running. Cancellation remains best-effort, and ids that never arrive cannot be canceled.
- `ProviderChain.failover()` without `priorAttempts` no longer guesses the failed tier when the provider appears multiple times in the resolved chain, and no longer restarts the budget when `budgetPoints` is passed without the ledger; both return `INVALID_INPUT`. With a unique provider name it resumes after that binding and reports the correct `tier`.

### Notes

- `instanceof ProviderError` in userland code is still false across copies. Use `isProviderError()` or `toProviderError()` when a plugin's errors must be understood by another copy; see `docs/errors.md`.

## [0.1.0] - 2026-12-27

### Added

- Framework-agnostic core with zero runtime dependencies: task types, outputs (image, video, audio), `AIProvider`, error contract and `ProviderChain` fallback orchestration.
- `ProviderChain` with recoverable/terminal error handling, credential skipping, `maxAttempts` and `budgetPoints` guardrails, attempts ledger with `tier` / `fallbackFrom`, typed `FAILED_REASON`, usage events and pluggable cost calculator.
- Unified HTTP JSON client: timeouts, 5xx/408/429/network retries, `Retry-After`, exponential backoff with jitter, opt-in extra retry predicates, abort handling and readable upstream response diagnostics (`LlmUpstreamResponseError`, `readUpstreamJson`, `upstreamShapeError`).
- Layered credentials: `EnvCredentialProvider` (six bundled providers, overridable env names/base URLs) and `ProviderCredentialResolver` (explicit > custom resolvers > env > defaults).
- `JsonModelCatalog` with resolution pricing, provider bindings, route-mode matching, reference capability flags, resolution-to-provider-model maps and variant expansion.
- `defineConfig()` / `createClient()` composition helpers, plus direct-provider mode when no catalog is supplied.
- `runTask()` task lifecycle runner: submit, exponential-backoff polling, terminal states, timeout, `AbortSignal` cancellation and updates.
- `ProviderRegistry` and `defineProvider()` plugin API with one-call registration of the six bundled adapters and overridable per-request timeouts.
- Bundled adapters: Ark, Wanx (DashScope), LLMS.BEST (third-party aggregator, community/experimental), Agnes, SenseNova and MiniMax TTS (implements `AIProvider` for `TEXT_TO_SPEECH`).
- Optional NestJS adapter at `omniweave/nest` with dynamic module factories and legacy-compatible injection tokens.
- Testing utilities at `omniweave/testing`: `createMockProvider`, `createMockFetch`.
- Examples: offline mock quickstart, synchronous image quickstart and asynchronous two-tier video fallback chain.
- English and Chinese READMEs, provider guide, error reference, configuration guide, MIT license, contributor and security guides, and a Node 18/20/22 CI workflow.

### Notes

- LLMS.BEST is an independent third-party gateway integration and is not affiliated with any model vendor.
- Model identifiers change upstream; override allow-lists and the model catalog as needed.
- SenseNova is synchronous and does not implement `queryStatus`; calling it returns `UNSUPPORTED_OPERATION`.
- Requesting status from Agnes propagates errors instead of reporting `RUNNING`.
