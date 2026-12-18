![Banner](assets/banner.png)

# Semantic Graph Healer

Structural diagnosis and repair for large Obsidian knowledge graphs.

[![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)](https://github.com/lostpeanut09/semantic-graph-healer)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![CI](https://github.com/lostpeanut09/semantic-graph-healer/actions/workflows/quality.yml/badge.svg)](https://github.com/lostpeanut09/semantic-graph-healer/actions/workflows/quality.yml)

An Obsidian plugin that diagnoses and repairs structural problems in large knowledge graphs (orphans, semantic conflicts, asymmetric links, missing chain links, hierarchy cycles, sink notes) and suggests — and applies — fixes. Desktop-first; open source over GPL-3.0; published on GitHub and the Obsidian community directory.

It is built for researchers and curators managing large digital gardens where manual link auditing is no longer feasible: it indexes the vault, detects the topology damage, ranks likely repairs with graph metrics and optional local AI, and applies them through one reviewed, undoable write path.

## Requirements

- **Obsidian 1.13.2** or later (desktop)
- `minAppVersion`: **1.13.2**

Optional integrations (never required) are listed under [Optional integrations](#optional-integrations).

## Installation

- **Community plugins (stable):** open *Settings → Community plugins → Browse*, search for **Semantic Graph Healer**, then **Install** and **Enable**.
- **BRAT (beta builds):** install [BRAT](https://github.com/TfTHacker/obsidian42-brat), run *BRAT: Add a beta plugin for testing*, enter `lostpeanut09/semantic-graph-healer`, select the release, then enable **Semantic Graph Healer**.
- **Manual:** copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/semantic-graph-healer/` and enable the plugin from *Community plugins*.

### For developers

```bash
git clone https://github.com/lostpeanut09/semantic-graph-healer.git
cd semantic-graph-healer
npm ci
npm run build
```

## Quick start

1. Enable **Semantic Graph Healer** in *Settings → Community plugins*.
2. Open the dashboard from the command palette (`sgh-open-dashboard`).
3. Review a finding: each row carries its confidence and an explanation, and the reasoning tab shows why a repair was proposed.
4. Apply a suggestion through the confirmation modal, or use **Apply all suggestions** for a high-confidence batch. Every applied batch can be undone.
5. Optionally configure a provider in *Settings → Semantic Graph Healer → AI & privacy*; with no provider configured the plugin is fully local.

## What it does

### Structural detection

Every finding is typed and explainable: it carries its kind, confidence, affected notes, a plain-language explanation and a suggested repair. The shipped detectors cover:

- **Orphans** and **isolated clusters** — notes with no meaningful connection.
- **Broken links** (source → target) and **missing reciprocals** — asymmetric directional links.
- **Structural gaps** and **bridge notes** — a chain `A -> C` where a note `B` logically fits, and bridges that need scrutiny.
- **Hierarchy cycles** ("Ouroboros"), **branching violations** and **taxonomic skips**.
- **Black holes / sinks** and **MOC saturation**, including black-hole counting inside `.canvas` files.
- **Semantic incongruences** (multi-valued properties), **structural deviation** and health axes (connectivity, link integrity, structure, freshness) with graph-density bands.

### Graph analysis and ranking

The "why this suggestion" evidence layer runs in a worker at vault scale: PageRank authorities (with a degree fallback on dense graphs), betweenness centrality (sampled above a density threshold), harmonic closeness, Louvain communities with MOC suggestions for large clusters, clustering coefficients, co-citation pairs, and link prediction blended from Jaccard, Adamic-Adar and Resource Allocation indices. A single HTR ranking formula (similarity, folder depth, centrality) orders every candidate list.

### Repair with a safety net

All mutations go through one write path with sequential writes and a lock: suggestion review, confirmation, execution, history and undo. It supports **Triple Relink** (`A → B → C` chain rewrites), winner/loser resolution of semantic conflicts, a permanent ignore list for note pairs, batch repair with per-item states, adaptive learning from accepted/ignored suggestions (visible and resettable), tag propagation, MOC creation and orphan reconnection. Destructive operations require the confirmation modal's single-use token, and undo is atomic by batch id using durable mementos.

### Dashboard and reports

The Svelte dashboard filters every finding kind, shows confidence and explanations, and offers per-item and batch actions, a reasoning view, an analysis table and a graph popup. It virtualizes long lists, supports keyboard navigation, and exports CSV, JSON, Markdown and a health report. An onboarding wizard verifies optional dependencies on first run.

### 3D graph view

The 3D view renders the typed graph as a force graph with level-of-detail tiers, community coloring, ghost nodes and confidence-styled links, and focuses a note when you open it from a finding row. It degrades gracefully when WebGL is unavailable.

### Performance

Analysis runs off the main thread in an inline Blob worker once the vault crosses the node threshold (default 2 000 notes), with a persistent IndexedDB index, an LRU cache and batched worker messages. Below the threshold the same analysis code runs inline.

## AI and network use

Nothing leaves this device by default: with no provider configured, the plugin is fully local and deterministic and makes no network calls.

When you configure a provider, prompts and bounded note excerpts go only to the endpoint you entered (Ollama, LocalAI, or an OpenAI-compatible API, localhost by default). Tribunal token counts are logged per request; no currency conversion is applied. A cloud endpoint receives the same content only when you explicitly select one.

The optional in-plugin embeddings CDN route, only when you explicitly enable it, fetches the pinned transformers.js build at `https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.web.js` (executed only after its SHA-256 matches the digest pinned in code), the ONNX WebAssembly runtime from that same jsDelivr package directory, and the configured model's weights (default `Xenova/all-MiniLM-L6-v2`) from the Hugging Face hub at `https://huggingface.co/<model-id>` — a custom model id fetches that repository instead. The in-plugin path route instead loads the runtime from a folder you choose.

The optional System-1 route calls the Jev-compatible API at the endpoint you entered for System-1 (no locality is enforced on that address). Its probabilities are uncalibrated: they are not validated on your vault and may be wrong, and deterministic scoring remains authoritative.

API keys are stored in the device keychain (SecretStorage), never in settings or logs. The plugin collects no telemetry.

## Privacy

Semantic Graph Healer is local-first: it has no telemetry, no analytics and no ads. Data stays on your device unless you explicitly configure a route that sends it.

Exactly what can leave the device, and when:

- **AI provider (only when you configure one):** prompts and bounded note excerpts go to the endpoint you entered (Ollama, LocalAI or an OpenAI-compatible API; localhost by default, a cloud endpoint only when you select one).
- **Embeddings CDN (only when you explicitly enable the in-plugin CDN route):** the pinned transformers.js build is fetched from jsDelivr - executed only after its SHA-256 matches the digest pinned in code - together with the ONNX runtime from the same package directory, and model weights from the Hugging Face hub at `https://huggingface.co/<model-id>`.
- **System-1 tribunal (only when you configure it):** requests go to the Jev-compatible endpoint you entered; no locality is enforced on that address.

What is stored locally: analysis output under `.sgh/`, settings in `data.json`, and IndexedDB caches for the index and repair history. API keys live in the OS keychain through Obsidian's SecretStorage, never in settings or logs.

**Telemetry: none** - no analytics, no crash reporting, no usage metrics.

Contact: open an issue at <https://github.com/lostpeanut09/semantic-graph-healer/issues> for any privacy question.

## Automation and URI contract

The plugin exposes a small automation facade to other plugins and scripts at `app.plugins.getPlugin('semantic-graph-healer').automation`. It has exactly five methods: `runAnalysis`, `getSuggestions`, `getMetrics`, `executeBatch` and `undoBatch`. Every method returns plain JSON-serializable data or a typed `Result`, never live internal objects, and no plan id is exposed before an execute is confirmed. The same work is available from the command palette as `sgh-run-analysis` (run the analysis) and `sgh-export-analysis-json` (write the report to `.sgh/analysis.json`).

### `obsidian://sgh` URI

Automation is driven through the registered protocol handler `obsidian://sgh?op=analyze|suggestions|metrics|execute|undo` (for example `obsidian://sgh?op=metrics`). The operation travels in `op` because Obsidian reserves the `action` field for the registered handler name; `action=sgh` is accepted.

Parameters:

- `op` (required): one of `analyze`, `suggestions`, `metrics`, `execute`, `undo`.
- `vault` (optional): accepted for URI compatibility and ignored - the handler always acts on the vault that received the URI.
- `output` (optional, every operation): a vault-relative `.json` path inside `.sgh/` for the JSON result; `execute` and `undo` write the projected batch report.
- `suggestions`: optional `kind`, `detector`, `minConfidence` and `note` filters.
- `execute`: `finding` or `detector`, plus optional `minConfidence` and `limit`.
- `undo`: a required `batch` id.

Unknown or extra parameters are rejected with a typed Notice and nothing runs. The `token`, `planId` and `confirm` parameters are never accepted over the URI.

### Safety and output

Read-only verbs (`analyze`, `suggestions`, `metrics`) are unauthenticated and run directly. `execute` and `undo` always require an in-app confirmation dialog; cancelling it changes nothing. A URI alone never mutates the vault and never supplies a confirmation token.

Output is local-only: `output` must be a `.json` path inside the hidden `.sgh/` folder, written through the vault adapter, so it is never shown in the file explorer or the graph. Without `output`, a Notice summarizes the result instead. Reports contain vault note paths and explanations only — no settings and no secrets. No x-callback parameters are used.

### Optional integrations

Three community plugins are supported optionally. Each is capability-detected at runtime and none is required:

- **Datacore** `0.1.29` (tested): enrichment only.
- **Smart Connections** `4.7.2` (tested): similarity through its environment API, with a bounded read-only `.smart-env` ajson fallback; the 4.x externalized layout degrades to a typed result.
- **Breadcrumbs** `4.23.0` (tested, from `michaelpporter/breadcrumbs`): typed `up`/`down`/`next`/`prev` edges from a snapshot.

All three are optional, read-only and local-only: they make no network calls. Each runs behind a circuit breaker, so a failing integration returns a typed error and is isolated. When an integration is absent, disabled or broken, core detection, analysis and repair are unchanged. No additional dependencies are required.

## Development

All development and testing happens in the dedicated `test-vault/` directory. Development and testing are local-only: with no provider configured the plugin makes no network calls, and the only network paths are the AI routes you explicitly configure (see "AI and network use" above), such as Ollama on `localhost`. The author's personal vault (`<protected vault>`) is never a dev/test target.

```bash
npm ci          # install dependencies
npm run build   # bundle with esbuild (also deploys into the test vault)
npm run dev     # build in watch mode (deploys on every rebuild)
npm run deploy  # one-shot copy of the build into the test vault
npm run lint    # eslint
npm run test    # vitest (npm run test:coverage adds coverage)
```

### Development loop (test vault)

1. Install the [`hot-reload`](https://github.com/pjeby/hot-reload) community plugin into `test-vault/.obsidian/plugins/hot-reload/` and enable it.
2. Run `npm run dev` (watch) or `npm run deploy` (one-shot). Every successful build copies `main.js`, `manifest.json` and `styles.css` into `test-vault/.obsidian/plugins/semantic-graph-healer/` (the folder comes from `manifest.json`'s `id`, not the repository folder name).
3. Override the destination with the `TEST_VAULT_PLUGIN_DIR` environment variable when the vault lives elsewhere.
4. Hot reload: the deploy touches `.hotreload` in the plugin folder when `hot-reload` is installed, and `hot-reload` reloads the plugin after 750 ms of silence. If the reload does not fire, fall back to reloading the plugin manually from the command palette.
5. The deploy is worktree-safe: the repository root comes from the script location, not the current directory, so each worktree deploys its own build.

More detail: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md), [docs/TESTING.md](docs/TESTING.md) and [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

This project is licensed under the **GPL-3.0-or-later** license. See [LICENSE](LICENSE) for details.
