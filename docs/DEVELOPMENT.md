<!-- generated-by: gsd-doc-writer -->

# Development

How to build, run and change Semantic Graph Healer locally.

## Local setup

1. Clone and install:

   ```bash
   git clone https://github.com/lostpeanut09/semantic-graph-healer.git
   cd semantic-graph-healer
   npm ci
   ```

2. Use Node.js `>=24.15.0` (the `engines` floor; jsdom 30 requires it).
3. Prepare the dedicated test vault: `test-vault/` with the plugin installed and the `hot-reload` community plugin enabled. The README's [development loop](../README.md#development-loop-test-vault) walks through it, including the `TEST_VAULT_PLUGIN_DIR` override.
4. `npm run dev` watches, rebuilds and deploys into the test vault on every successful build.

There is no `.env` file and no dev server: the plugin's host is Obsidian itself.

## Build commands

| Command | Description |
|---------|-------------|
| `npm run build` | Typecheck both projects, then the production esbuild bundle (also deploys to the test vault) |
| `npm run dev` | Watch build with inline sourcemaps, deploying on every rebuild |
| `npm run typecheck` | `tsc --noEmit` for the source project and the test project |
| `npm run deploy` | One-shot copy of the current build into the test vault |
| `npm run lint` | ESLint over the repository |
| `npm run knip` | Dead-code / unused dependency check (`knip --production`) |
| `npm run test` | Vitest, full suite |
| `npm run test:coverage` | Vitest with V8 coverage (benchmarks excluded) |
| `npm run test:scale` | Opt-in scale benchmarks against large synthetic graphs |
| `npm run release:check` | The full release gate: typecheck, tests, build, bundle size, version sync, release policy |
| `npm run version` | Bump `manifest.json`/`versions.json` from `package.json` |
| `npm run version:check` | Print the manifest version |

The bundle is a single `main.js` (CommonJS) built from `src/main.ts` by `esbuild.config.mjs`, with the analysis worker inlined as a Blob worker. `obsidian`, Electron and CodeMirror packages stay external.

## Code style

- **ESLint 9 (flat config)** - `eslint.config.mts`, typed rules through `typescript-eslint` plus the official `eslint-plugin-obsidianmd` rules. Run with `npm run lint`.
- **Prettier** - formatting is applied by `lint-staged` on commit (`.lintstagedrc.json`); there is no custom Prettier config, so the defaults apply.
- **TypeScript 5.9.3, strict** - two projects: `tsconfig.json` (source) and `tsconfig.test.json` (tests).
- **Svelte 5 runes** - the dashboard lives in `src/ui/`; keep `.svelte` components declarative and let TypeScript own the logic.
- Pre-commit runs `eslint --fix` + `prettier --write` on staged files through `lint-staged`.

## Branch conventions

Branch convention: use short kebab-case names prefixed by area, e.g. `dashboard-filters` or `repair-undo`. Commit messages are anonymous and semantic: scoped subjects such as `feat(detection): ...` or `fix(keychain): ...`, never phase numbers or internal phase names. Use the same style for branches and PR titles.

## PR process

There is no pull-request template. Before opening a PR:

1. Work through a GSD entry point rather than ad-hoc edits: `/gsd-execute-phase` for planned work, `/gsd-quick` for small fixes, `/gsd-fast` for trivial inline tasks, `/gsd-debug` for investigations (see [CONTRIBUTING](../CONTRIBUTING.md)).
2. Keep the docs and their tests in sync - README disclosures, ARCHITECTURE and CONTRIBUTING are pinned by tests.
3. Run `npm run release:check` (or at minimum `npm run typecheck && npm test && npm run lint`) and keep it green.
4. Describe the change semantically; do not mention phases, roadmaps or internal planning in the commit, branch or PR text.

## See also

- [TESTING](TESTING.md) - test layout, coverage and CI
- [CONFIGURATION](CONFIGURATION.md) - settings and defaults
- [RELEASING](../RELEASING.md) - the publish checklist
