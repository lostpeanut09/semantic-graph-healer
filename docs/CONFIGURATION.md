<!-- generated-by: gsd-doc-writer -->

# Configuration

Semantic Graph Healer is configured inside Obsidian. There is no config file to hand-edit and no environment variable the plugin reads at runtime: settings are declarative controls in *Settings → Semantic Graph Healer*, validated on every read and persisted by Obsidian.

## Where configuration lives

| Surface | Location | Purpose |
|---------|----------|---------|
| Settings UI | *Settings → Semantic Graph Healer* | The only supported way to change plugin settings |
| `data.json` | `<config-dir>/plugins/semantic-graph-healer/data.json` | Persisted settings (Obsidian-managed, synced with the vault) |
| Keychain | OS credential store via Obsidian `SecretStorage` | AI provider API keys; `data.json` keeps only the secret *name* |
| Analysis output | `.sgh/` inside the vault | JSON reports and exported analysis |
| Index and repair history | IndexedDB (device-local) | Persistent index cache and repair mementos |

Every settings leaf has a schema default (`src/model/schemas.ts`), so a missing, partial or malformed `data.json` still parses to a complete settings object instead of failing to load. Hand-editing `data.json` is possible but unsupported: the plugin validates and clamps values (for example AI timeouts are bounded to 3 000–60 000 ms).

## Environment variables

The plugin itself reads no environment variables. Two developer-side variables exist:

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `TEST_VAULT_PLUGIN_DIR` | Optional | `test-vault/.obsidian/plugins/semantic-graph-healer` | Overrides where `npm run deploy`/`npm run dev` copy the build (`scripts/install-to-test-vault.mjs`) |
| `MOCK_SEED` | Optional | unset (generator default) | Seed for `scripts/generate-mock-vault.mjs` so a generated mock vault is reproducible |

## Settings pages

The tab is built with Obsidian's declarative settings API (`getSettingDefinitions()` in `src/settings.ts`), grouped into sub-pages. Obsidian's settings search indexes every control.

| Page | Controls | What it changes |
|------|----------|-----------------|
| **Profile** | Active profile (Balanced / Privacy / Performance / Custom); Onboarding wizard | A preset bundle over the profiled controls. *Balanced* restores the defaults, *Privacy* guarantees the AI kill-switch is off, *Performance* changes only the two routing thresholds. Manual edits after a preset turn the identity into *Custom*. The wizard re-opens the first-run dependency/profile/export setup. |
| **Analysis** | Automatic diagnostics (informational row) | Detection runs automatically when the dashboard opens with the default threshold; this release exposes no separate detection controls. |
| **Repair** | Ignored note pairs (count + clear), Learned weights (reset), Tag propagation threshold/exclusions | Excludes note pairs from suggestions, resets adaptive learning, and tunes tag propagation. |
| **AI & privacy** | Enable AI diagnostics, provider, endpoint, model, provider key, secondary endpoint/model/key, primary/secondary/validator timeouts, embedding route, in-plugin embeddings + path, strict output filter, System-1 enable/endpoint/timeout, network-use and token-count disclosures | Everything that can talk to a model. `disabled` is the default provider: with no provider configured the plugin is fully local. |
| **Performance** | Worker threshold, Max batch size, Persist index | Notes at or above the threshold are analyzed in the worker (default `2000`), the batch size caps notes per worker message (default `500`), and the index persists in IndexedDB across reloads. |
| **Data & export** | Export folder | Where CSV/JSON/Markdown/health-report exports are written; empty uses the plugin's default export folder. |

API keys are typed in the settings UI but stored in the OS keychain; `data.json` only stores the key's name. A second provider key is optional and falls back to the primary key.

## Defaults

The persisted defaults, from `settingsSchema`:

| Key | Default |
|-----|---------|
| `ai.enabled` | `false` |
| `ai.provider` | `'disabled'` |
| `ai.endpoint` | `'http://localhost:11434'` |
| `ai.model` | `'nomic-embed-text'` |
| `ai.primaryTimeoutMs` / `secondaryTimeoutMs` / `validatorTimeoutMs` / `system1TimeoutMs` | `10000` / `20000` / `15000` / `10000` (clamped to 3 000–60 000) |
| `ai.embeddingRoute` | `'provider'` |
| `ai.inPluginEmbeddingsEnabled` | `false` |
| `ai.inPluginModelId` | `'Xenova/all-MiniLM-L6-v2'` |
| `ai.strictOutputFilterEnabled` | `true` |
| `ai.system1Enabled` | `false` |
| `ai.system1Endpoint` | `'http://127.0.0.1:8017'` |
| `ai.system1Model` | `'rizzo-latest'` |
| `diagnostics.autoRunOnOpen` | `true` |
| `diagnostics.minScoreThreshold` | `0.3` |
| `thresholds.minLinkDensity` / `maxOrphanLinks` | `0.1` / `5` |
| `thresholds.workerThreshold` / `maxBatchSize` | `2000` / `500` |
| `thresholds.persistIndex` | `true` |
| `repair.ignoredPairs` / `repair.learnedWeights` | `[]` / `{}` |
| `profile.active` | `'balanced'` |
| `profile.onboardingCompleted` | `false` |
| `profile.exportFolder` | `''` |

A few persisted leaves (for example the diagnostics score threshold and orphan/link-density limits) back internal behavior and are not surfaced as controls in this release; they keep their schema defaults unless changed by a future settings page.

## Required vs optional

Nothing is required: the plugin starts and runs fully locally with the defaults above. AI is opt-in (`ai.provider: 'disabled'`), each integration is capability-detected, and every external route degrades to a typed result when absent.

## Per-environment overrides

There are no development/staging/production config files. The two real environments are vaults:

- **`test-vault/`** for development and testing (see the README development loop); `TEST_VAULT_PLUGIN_DIR` points the deploy at it when it lives elsewhere.
- **Your own vault** for use, where you configure providers and profiles through the settings UI.

Within one vault, the profile presets are the per-context override mechanism (for example *Privacy* before working with sensitive notes, *Performance* on very large vaults).

## See also

- [README](../README.md) - AI and network use, privacy, installation
- [TESTING](TESTING.md) - the test suite and CI gates
