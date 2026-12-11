# Semantic Graph Healer

An Obsidian plugin that diagnoses and repairs structural problems in large knowledge graphs (orphans, semantic conflicts, asymmetric links, missing chain links, hierarchy cycles, sink notes) and suggests — and applies — fixes. Desktop-first; open source over GPL-3.0; published on GitHub and the Obsidian community directory.

## Requirements

- **Obsidian 1.14.5** or later (desktop)
- `minAppVersion`: **1.13.0**

## Development

All development and testing happens in the dedicated `test-vault/` directory. This is a **local-only, no-network** development model: the plugin runs entirely offline within Obsidian and makes no external API calls. This release ships no AI features and makes no AI or network calls; once AI features ship, the only network path will be a provider you explicitly configure, such as Ollama on `localhost`. The author's personal vault (`<protected vault>`) is never a dev/test target.

```bash
npm ci          # install dependencies
npm run build   # bundle with esbuild (also deploys into the test vault)
npm run dev     # build in watch mode (deploys on every rebuild)
npm run deploy  # one-shot copy of the build into the test vault
npm run lint    # eslint
npm run test    # vitest with coverage
```

### Development loop (test vault)

1. Install the [`hot-reload`](https://github.com/pjeby/hot-reload) community plugin into `test-vault/.obsidian/plugins/hot-reload/` and enable it.
2. Run `npm run dev` (watch) or `npm run deploy` (one-shot). Every successful build copies `main.js`, `manifest.json` and `styles.css` into `test-vault/.obsidian/plugins/semantic-graph-healer/` (the folder comes from `manifest.json`'s `id`, not the repository folder name).
3. Override the destination with the `TEST_VAULT_PLUGIN_DIR` environment variable when the vault lives elsewhere.
4. Hot reload: the deploy touches `.hotreload` in the plugin folder when `hot-reload` is installed, and `hot-reload` reloads the plugin after 750 ms of silence. If the reload does not fire, fall back to reloading the plugin manually from the command palette.
5. The deploy is worktree-safe: the repository root comes from the script location, not the current directory, so each worktree deploys its own build.

## License

This project is licensed under the **GPL-3.0-or-later** license. See [LICENSE](LICENSE) for details.
