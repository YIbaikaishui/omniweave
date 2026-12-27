# Contributing to omniweave

Thanks for taking the time to improve omniweave. This guide covers the local workflow and the expectations for pull requests.

## Development setup

Requirements: Node.js 18.18 or newer and npm.

```bash
npm install
npm run build
npm run typecheck
npm run typecheck:examples
npm run lint
npm test
```

`npm run test:coverage` enforces the coverage thresholds used in CI (lines 85%, branches 75%, functions 85%).

## Project layout

| Path | Purpose |
| --- | --- |
| `src/core/` | Framework-agnostic types, errors, HTTP client, catalog, credentials, registry, chain and task runner |
| `src/providers/` | Bundled provider adapters |
| `src/utils/` | Multimodal input normalization and task id helpers |
| `src/testing/` | Mock provider and mock fetch helpers exported at `omniweave/testing` |
| `src/nest/` | Optional NestJS adapter exported at `omniweave/nest` |
| `tests/` | Vitest suites, including the shared ten-class provider error contract |
| `examples/` | Runnable examples; `examples/mock-quickstart.ts` runs offline in CI |
| `docs/` | Provider, error and configuration references |

## Guidelines

- Keep the core framework-agnostic. `@nestjs/common` is an optional peer and may only be imported from `src/nest/`.
- Keep `dependencies` empty. Use Node built-ins and `globalThis.fetch`; injectable fakes belong in tests.
- Do not use `any` in `src/`. Public types must compile under `strict`, `noUncheckedIndexedAccess` and `noImplicitOverride`.
- Route every provider HTTP call through `HttpClient` / `BaseProvider.requestJson`. Do not add per-provider retry loops.
- Return English error messages with stable `ErrorCode` values and an explicit `recoverability`.
- Never commit real API keys, account-specific model experiments, private hosts or personal paths.
- Any provider change must keep the ten-class error contract green: 400, 401, 403, 404, 429, 500, 503, timeout, content moderation and HTML 200. See `tests/provider-error-cases.ts`.
- Add tests for behavior changes. Bug fixes should include a regression test.
- Update the relevant docs (`README.md`, `README.zh-CN.md`, `docs/*.md`) when public behavior changes.

## Adding a provider

1. Implement `AIProvider` in `src/providers/<name>.ts`, extending `BaseProvider` for shared credentials, timeout, HTTP and error helpers.
2. Return typed `ProviderError`s (or throw them from `queryStatus`); catch errors in `process` and return `{ error }`.
3. Export the class and its options type from `src/index.ts`.
4. Register it through `defineProvider()` / `ProviderRegistry` (or add it to the bundled registry when it belongs in core).
5. Add a test file covering happy paths, shape errors, and the shared error contract table.

## Commits and pull requests

- Use clear, focused commits and describe the user-visible change.
- Run all checks from the development setup section before opening a pull request.
- Call out breaking changes and any provider-specific caveats in the pull request description.

## Reporting security issues

Please do not open public issues for vulnerabilities. Follow [SECURITY.md](SECURITY.md).
