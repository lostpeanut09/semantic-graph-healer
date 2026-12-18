<!-- generated-by: gsd-doc-writer -->

# Testing

Semantic Graph Healer is tested with Vitest 5 under jsdom, with the Obsidian API mocked and a worker environment for the analysis pipeline.

## Framework and setup

- **Runner:** `vitest` 5 (`vite` 8), config in `vitest.config.ts`.
- **Environment:** `jsdom`, globals enabled, `tests/**/*.test.ts` and `tests/**/*.spec.ts` included.
- **Obsidian mock:** the `obsidian` module is aliased to `tests/obsidian.ts`, backed by `obsidian-test-mocks` (`obsidian-test-mocks/vitest-setup`), which throws on any unmocked property instead of silently returning `undefined`.
- **Worker tests:** `@vitest/web-worker` runs the analysis worker entry points.
- **IndexedDB:** `fake-indexeddb` via `tests/setup/indexeddb.ts`.
- **Shared fixtures:** `tests/conftest.ts` (vault/plugin fixtures), with the layout mirroring `src/` (`tests/core`, `tests/integrations`, `tests/ai`, `tests/release`, ...).
- **Install first:** `npm ci` (Node `>=24.15.0`).

## Running tests

```bash
npm test                 # full suite once (vitest run)
npm run test:coverage    # V8 coverage, benchmarks excluded
npm run test:scale       # opt-in scale benchmarks (large synthetic graphs)
npx vitest run tests/readme.compliance.test.ts   # one file
npx vitest               # watch mode
```

The scale suite needs `--mode scale` and runs without file parallelism (`package.json` wires this); it is not part of the default run.

## Writing new tests

- Name files `*.test.ts` (or `*.spec.ts`) and place them in the directory that mirrors the source: a test for `src/core/detection/x.ts` goes under `tests/core/detection/`.
- Import fixtures from `tests/conftest.ts` instead of hand-building plugin/vault state; import Obsidian values from `'obsidian'` - the alias resolves to the shared mock at test time.
- Prefer a positive case plus a *firing control* (a known-bad input that must fail) for every guard, matching how the release docs suite and the policy checks are tested.
- The docs are tested too: `tests/docs.tsdoc.test.ts` enforces TSDoc on exported symbols, and `tests/readme.compliance.test.ts` / `tests/release/` pin the README disclosures, ARCHITECTURE module list, CONTRIBUTING scripts and RELEASING checklist. When you change a pinned document, update its test alongside it.

## Coverage requirements

`vitest.config.ts` enforces V8 thresholds, set slightly below the measured baseline so any regression fails:

| Type | Threshold |
|------|-----------|
| Statements | 85 |
| Branches | 75 |
| Functions | 92 |
| Lines | 87 |

The config also documents the known zero-hit functions and why each is excluded from concern.

## CI integration

`.github/workflows/quality.yml` (**Quality**) runs on pushes and pull requests to `main`/`master` (and manually), across a matrix of Ubuntu, Windows and macOS on Node 24 and 26:

1. `npm ci`
2. `npm run typecheck`
3. `npx eslint .`
4. `npx knip --production`
5. `npx vitest run --coverage`
6. `node esbuild.config.mjs production`
7. `node scripts/check-bundle-size.mjs --report` - the bundle gate warns above 1.5 MiB and fails at 5 MB (the Obsidian Sync per-file cliff)

`.github/workflows/release.yml` builds and attests the release artifacts; the local equivalent is `npm run release:check`.

## See also

- [DEVELOPMENT](DEVELOPMENT.md) - the build scripts and contribution flow
- [CONTRIBUTING](../CONTRIBUTING.md) - the rules for changes
