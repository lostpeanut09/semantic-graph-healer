# Contributing

Thanks for helping improve Semantic Graph Healer. This file carries the rules; the [README](README.md) is the source for setup, the development loop and the feature surface.

## Ground rules

- **Develop only in `test-vault/`.** All development and testing happens in the dedicated `test-vault/` directory; the author's personal vault is never a dev/test target.
- **Never commit `main.js`.** It is a build artifact produced by esbuild; only source, `manifest.json`, `versions.json` and `styles.css` are tracked.
- **Keep the docs honest.** Policy-facing text (README disclosures, ARCHITECTURE, this file) is pinned by tests - update the document and its test together.
- Desktop only: the plugin targets Obsidian desktop (`isDesktopOnly: true`), floor `minAppVersion` in `manifest.json`.

## Scripts

| Command | Purpose |
|---------|---------|
| `npm run build` | Typecheck, then bundle with esbuild (production) |
| `npm run dev` | Watch build, deploying into the test vault on every rebuild |
| `npm run deploy` | One-shot copy of the build into the test vault |
| `npm run lint` | ESLint over the repo |
| `npm run test` | Vitest (the full suite; `npm run test:coverage` adds coverage) |
| `npm run release:check` | The full release gate: typecheck, tests, build, bundle size, version sync, release policy |

`npm run test:scale` runs the opt-in scale benchmarks against large synthetic vaults.

## Workflow

Work is driven through GSD entry points rather than ad-hoc edits: `/gsd-execute-phase` for planned phase work, `/gsd-plan-phase` to plan a phase, `/gsd-quick` for small fixes and `/gsd-fast` for trivial inline tasks, `/gsd-debug` for investigations. See [AGENTS.md](AGENTS.md) for the project instructions that apply to every session.

## Integration pin maintenance

The optional integrations are pinned and documented in the README (Datacore `0.1.29`, Smart Connections `4.7.2`, Breadcrumbs `4.23.0`, plus the Obsidian API floor). Pins are not promises of forever-compatibility:

- Each integration is capability-detected at runtime and runs behind a circuit breaker, so when a new upstream version changes its API the plugin degrades to a typed result instead of breaking detection. A capability probe reporting skew is the signal to re-verify, not to panic.
- To re-verify a pin when the ecosystem moves: install the new version in `test-vault/`, run the integration tests under `tests/integrations/`, exercise the affected feature against the test vault, and update the pin in the README and the adapter only when the probe confirms the new API shape.
- Obsidian API moves are gated by the `minAppVersion` floor: bump it only with `obsidian` typings, and let the version-sync gate fan the change out to every consumer.

Dependabot rules:

- **Never merge the TypeScript 7 PR.** The 2026 toolchain (typescript-eslint, svelte-check, eslint-plugin-obsidianmd) does not support TS 7; revisit only when typescript-eslint ships TS 7.1 support.
- Test a `@ladybugdb/wasm-core` bump with `npm run test:scale` before merging - the wasm graph engine is exercised only at scale.
- Dev-only dependency bumps are low risk: `npm run release:check` is the gate; merge them when it stays green.

## Releasing

For the publish path (version bump, tag, GitHub release, BRAT beta, community submission and rollback) see `RELEASING.md`.

## License

By contributing you agree that your contributions are licensed under GPL-3.0-or-later, the license of this project - see [LICENSE](LICENSE).
