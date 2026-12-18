<!-- generated-by: gsd-doc-writer -->

# Getting started

This guide takes you from a fresh clone (or a fresh vault) to a working Semantic Graph Healer.

## Prerequisites

| Requirement | Version | When you need it |
|-------------|---------|------------------|
| Obsidian desktop | `1.13.2` or later | Always - the plugin is desktop-only (`isDesktopOnly: true`) |
| Node.js | `>=24.15.0` | Only to build from source or run the tests (`engines` in `package.json`) |
| npm | bundled with Node | Only to build from source |

Nothing else is required. There is no database, no server and no required third-party plugin.

## Installation

### Into a vault (users)

1. **Community plugins:** *Settings → Community plugins → Browse*, search for **Semantic Graph Healer**, then **Install** and **Enable**.
2. **BRAT (beta builds):** install [BRAT](https://github.com/TfTHacker/obsidian42-brat), run *BRAT: Add a beta plugin for testing*, enter `lostpeanut09/semantic-graph-healer`, select the release, then enable the plugin.
3. **Manual:** copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/semantic-graph-healer/` and enable it from *Community plugins*.

### From source (developers)

```bash
git clone https://github.com/lostpeanut09/semantic-graph-healer.git
cd semantic-graph-healer
npm ci
npm run build
```

The production build writes `main.js` and deploys it into `test-vault/` (see [DEVELOPMENT](DEVELOPMENT.md) for the full loop).

## First run

There is no standalone run mode: the plugin only runs inside Obsidian. The shortest verified path is:

1. Enable the plugin in a vault (the dedicated `test-vault/` for development).
2. Open the command palette and run **Open dashboard** (`sgh-open-dashboard`).
3. The dashboard runs detection on open and lists findings; select one to read its explanation, then apply a repair through the confirmation modal.

For a repository-only check, the test suite is the first run that needs no vault:

```bash
npm test
```

## Common setup issues

- **The plugin is not in the community directory yet.** While a release is pending directory review, install through BRAT or manually - the community search will not find it.
- **`npm ci` fails on an old Node.** The toolchain (jsdom 30) needs Node `>=24.15.0`; check `node --version` first.
- **The build deploys to the wrong vault.** Set `TEST_VAULT_PLUGIN_DIR` to the plugin folder of the vault you actually use; the default is `test-vault/.obsidian/plugins/semantic-graph-healer`.
- **Hot reload does not fire.** Install the `hot-reload` community plugin in the test vault, and if it still does not reload, disable/enable the plugin once from the command palette.
- **No AI features appear.** That is the default: configure a provider in *Settings → Semantic Graph Healer → AI & privacy* (Ollama on localhost works with no cloud account).

## Next steps

- [README](../README.md) - feature overview, privacy and the URI/automation contract
- [DEVELOPMENT](DEVELOPMENT.md) - build scripts, code style, contribution flow
- [TESTING](TESTING.md) - the test suite, scale benchmarks and CI gates
- [CONFIGURATION](CONFIGURATION.md) - every settings page and default
- [CONTRIBUTING](../CONTRIBUTING.md) - the rules for changes
