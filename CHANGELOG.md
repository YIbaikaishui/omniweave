# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
