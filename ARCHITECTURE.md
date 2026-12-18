# Architecture

Semantic Graph Healer is an Obsidian plugin written in TypeScript with a Svelte dashboard. esbuild bundles the single entry point `src/main.ts` into `main.js`, and one inline Blob Web Worker runs graph analysis off the main thread. This document describes the shipped tree under `src/` as it actually is - every top-level module is listed below, and `tests/release/docsSuite.test.ts` fails if one disappears from this file.

## Composition root

`main.ts` is the plugin entry and the only composition root. It extends Obsidian's `Plugin` and wires the whole application: it loads and validates settings, opens the IndexedDB index and the repair memento store, builds the optional-integration adapters behind circuit breakers, chooses the graph runner, registers commands, the settings tab, the URI handler and the automation facade, and tears everything down on unload.

`commands.ts` builds and registers the command-palette actions (run analysis, apply all, repair, semantic link, open the 3D view, export JSON). `settings.ts` hosts the declarative settings tab and the onboarding helpers. `types.ts` re-exports the validated settings schema and the `PluginSettings` type inferred from it.

## Layer map

| Module | Responsibility |
|--------|----------------|
| `src/main.ts` | Composition root and plugin lifecycle |
| `src/commands.ts` | Command-palette registration |
| `src/settings.ts` | Settings tab and onboarding |
| `src/types.ts` | Settings schema re-exports |
| `src/adapters/` | Obsidian-facing implementations of the ports: metadata cache oracle, native metadata/canvas sources, link-path resolution |
| `src/ai/` | AI providers, embeddings, the System-1 tribunal and prompt plumbing |
| `src/automation/` | Public automation facade, `obsidian://sgh` URI handler, JSON output writing |
| `src/core/` | The pure engine: indexing, detection, repair planning and execution |
| `src/infra/` | Runtime infrastructure: IndexedDB index, worker host and runner, LRU cache, serial queue, memento store |
| `src/integrations/` | Optional third-party adapters (Datacore, Smart Connections, Breadcrumbs), the composite source and the circuit breaker |
| `src/model/` | Shared domain types: graph, errors, schemas, note facts |
| `src/ports/` | The interfaces the core depends on: graph engine, metadata source, canvas source |
| `src/services/` | Orchestration services: detection, repair, keychain, logger, refresh scheduler, capability matrix |
| `src/ui/` | Svelte dashboard, modals and view components |
| `src/workers/` | The analysis worker entry, its protocol and the shared analysis core |

## Compute boundary

Heavy graph analysis never runs on the main thread once a vault is large. `src/workers/analysis.worker.ts` is the worker entry; it runs inside an inline Blob worker, must never import `obsidian` (enforced by `scripts/inlineWorkerPlugin.mjs`), and delegates to `src/workers/analysisCore.ts` over the message protocol in `src/workers/workerProtocol.ts`. `src/infra/workerHost.ts` and `src/infra/workerGraphRunner.ts` host the worker from the plugin side.

`src/core/index/thresholds.ts` routes between the two implementations of the same port: below the node cutoff (default 2 000 nodes) analysis runs inline through `InlineGraphRunner`, at or above it through `WorkerGraphRunner`. The main thread stays light - dashboard rendering, command handling and applying repairs - while the expensive detection work happens in the worker.

## Ports and adapters

`src/ports/` defines the seams the core depends on: `GraphRunner` (`ports/graphEngine.ts`), `MetadataSource` (`ports/metadataSource.ts`) and `CanvasSource` (`ports/canvasSource.ts`). `src/adapters/` implements them against Obsidian's APIs. `src/integrations/` composes the optional third-party metadata sources into one `CompositeMetadataSource` and isolates each behind a circuit breaker, so a failing integration degrades to a typed result instead of breaking detection.

## Data flow

1. Vault events and the metadata cache feed a metadata source, which produces `NoteFacts` (`src/model/noteFacts.ts`).
2. `src/core/index/vaultIndexService.ts` indexes the notes; the routed graph runner (inline or worker) builds the link graph.
3. `src/core/detection/` runs the detectors and produces a `DetectionReport` of findings.
4. `src/core/repair/planner.ts` turns suggestions into repair plans; `src/services/repairService.ts` executes them through `src/core/repair/executor.ts` against the vault.
5. `src/automation/` exposes the same services to other plugins and to `obsidian://sgh` as JSON-serializable results.

## Testing

Tests live under `tests/`, mirroring the source layout (`tests/core`, `tests/integrations`, `tests/release`, ...), with shared fixtures in `tests/conftest.ts` and the Obsidian mock in `tests/obsidian.ts`. `tests/docs.tsdoc.test.ts` enforces TSDoc on every exported symbol, `tests/readme.compliance.test.ts` and `tests/release/` pin the release-facing documents.

## Component diagram

```mermaid
graph TD
  Main[main.ts - composition root] --> UI[ui - dashboard, modals, 3D view]
  Main --> Automation[automation - facade and URI handler]
  Main --> Services[services - detection, repair, keychain, refresh]
  UI --> Services
  Services --> Core[core - indexing, detection, analysis, repair]
  Core --> Ports[ports - graph engine, metadata source, canvas source]
  Ports --> Adapters[adapters - Obsidian metadata cache and link resolution]
  Ports --> Integrations[integrations - Datacore, Smart Connections, Breadcrumbs]
  Ports --> Infra[infra - worker host, IndexedDB index, LRU cache, memento store]
  Infra --> Workers[workers - analysis worker entry, protocol, analysis core]
  Services --> AI[ai - providers, embeddings, System-1, tribunal]
  Core --> Model[model - graph, errors, schemas, note facts]
```

## Key abstractions

- `GraphRunner` (`src/ports/graphEngine.ts`) - the async main-thread face of the analysis worker: apply deltas/facts, detect, analyze, dispose. The inline and worker runners implement the same port.
- `MetadataSource` and `CanvasSource` (`src/ports/`) - the metadata and canvas seams the core reads through; `src/adapters/` implements them against Obsidian.
- `CompositeMetadataSource` plus the circuit breaker (`src/integrations/`) - one failure-isolated source composed from the optional integrations.
- `Result` and `GraphError` (`src/model/errors.ts`) - typed success/failure instead of thrown errors across boundaries.
- `TypedEdge` and `NoteFacts` (`src/model/graph.ts`, `src/model/noteFacts.ts`) - the normalized domain records every later stage consumes.
- `RepairPlan` and the executor (`src/core/repair/planner.ts`, `src/core/repair/executor.ts`) - the single mutation path with locks, mementos and undo.
- `WorkerHost` (`src/infra/workerHost.ts`) - owns the inline Blob worker's lifecycle and message protocol.
- The automation facade (`src/automation/`) - the public five-method API and the `obsidian://sgh` handler.
- The settings schema (`src/model/schemas.ts`) - zod-validated settings with per-key defaults, driving the declarative settings tab.

## Directory structure rationale

The tree is a layered ports-and-adapters architecture around a pure engine. `core/` never imports `obsidian`: it depends only on `model/` types and `ports/` interfaces, so the whole engine runs inside the worker. `adapters/` and `integrations/` are the outer ring that talks to Obsidian and third-party plugins; `infra/` owns runtime concerns (worker routing, persistence, caching, mementos) and `services/` orchestrates use cases over the engine. `ui/` and `automation/` are the two delivery surfaces, and `main.ts` is the only place they are all wired together.
