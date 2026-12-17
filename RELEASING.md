# Releasing Semantic Graph Healer

The publish path from a verified local build to a BRAT-available beta and a community-directory listing. Every step with an external side effect is marked `needs_human`: it acts under the maintainer's GitHub/Obsidian identity and is visible forever, so it is run by a person, never automatically.

The tag-driven workflow this checklist verifies lives in `.github/workflows/release.yml`.

## Pre-flight

All local and machine-checkable work runs first, and every leg must be green with no exceptions:

- `npm run release:check` - typecheck, full test suite, production build, bundle-size budget, version sync and the release policy checklist in one ordered chain.
- `npx vitest run --coverage` - the same suite with coverage, for the record.
- Confirm the working tree is clean and you are on the branch you intend to publish: `git status --short`.

Do not continue if any leg fails. Fix the cause, re-run, and only then proceed.

### Release notes draft

Draft the notes from the `[Unreleased]` block of `CHANGELOG.md` - added / changed / fixed / security, no internal phase names, no tokens, no keychain values. Review the draft before pasting it anywhere public; the release notes are published verbatim.

### Ratification list

Confirm these open values before tagging (they are costly to change after publication):

- `minAppVersion` in `manifest.json` - the true floor for the Obsidian APIs the plugin calls.
- `fundingUrl` in `manifest.json` - keep it only if donations are intended; remove it otherwise.
- Privacy placement - the `## Privacy` section in `README.md` is the policy-required location; an optional `PRIVACY.md` may add depth, never replace it.

## Version and tag

The tag **is** the manifest version, `x.y.z`, with no `v` prefix:

```bash
git tag <version>
git push origin <version>
```

- `<version>` must equal `version` in `manifest.json`; the release workflow re-checks this with `check-version-sync.mjs --tag`.
- Bump with `npm version --no-git-tag-version <x.y.z>` first if needed - it runs `version-bump.mjs` and updates `manifest.json` + `versions.json` together. The flag matters: plain `npm version` also creates a commit and a `v`-prefixed tag, and the release workflow rejects the `v` prefix. Commit the bump yourself, then create the tag explicitly with `git tag <x.y.z>`.
- `versions.json` only needs a new entry when `minAppVersion` changes; it is a repo-root file and is **not** a release asset.
- Pushing the tag also publishes the local history. The pending history rewrite and the merge to `main` must happen first - `needs_human`.

Tagging and pushing: `needs_human`.

## GitHub release

The tag push triggers the workflow, which builds, attests and creates a **draft** release:

```bash
gh release create "$tag" --title="$tag" --draft main.js manifest.json styles.css
```

Verify the draft before publishing:

```bash
gh release view <version>
gh attestation verify main.js --repo lostpeanut09/semantic-graph-healer
```

- `gh release view <version>` must show `main.js`, `manifest.json` and `styles.css` attached.
- Never publish a release with missing assets - the directory scans a release the moment it is published.

Publish the draft from the GitHub UI, or with `gh release edit <version> --draft=false`: `needs_human`. (Publishing is one-way: a deleted release stays visible.)

## BRAT beta verification

BRAT installs from GitHub releases and uses the release tag as its version source of truth. With a published release:

1. Install [BRAT](https://github.com/TfTHacker/obsidian42-brat) in `test-vault/`.
2. Run *BRAT: Add a beta plugin for testing* and enter `lostpeanut09/semantic-graph-healer`.
3. Select the release and confirm the installed version equals the tag.
4. Enable **Semantic Graph Healer**, open the dashboard and run one analysis.
5. After the next release, trigger a BRAT update and confirm it upgrades.
6. Uninstall cleanly.

This cannot be automated and is not claimed as verified until a person runs it: `needs_human`.

## Community directory submission

Submit through the dashboard at `community.obsidian.md` (the legacy `obsidian-releases` pull request is a fallback only):

- Confirm `LICENSE` (GPL-3.0) is present and recognized.
- Confirm the `README.md` disclosures: privacy, network use (AI providers, the in-plugin CDN), telemetry: none.
- Confirm the `manifest.json` `description` ends with a period, is under 250 characters and does not contain emoji.
- Confirm the GitHub repository About text describes the plugin without the phrase "Obsidian plugin" (the 2026 scanner flags "Obsidian" in short fields).
- Run the "Review branch" preview scan if available, and attach the review output.

Submission and the review result: `needs_human`.

## Rollback

- A published release can be deleted, but its tag, downloads and the directory listing remain visible - deletion is not an undo.
- Prefer publishing a fixed patch (`x.y.z+1`) over deleting: users already on the bad version only move forward through an update.
- `versions.json` keeps the mapping for each plugin version to its `minAppVersion`. If a bad release is pulled, leave its entry unless `minAppVersion` was wrong; the directory reads the entry for the version it installs.
- If a submission is rejected, fix the scanner finding, re-run `npm run release:check` and resubmit; do not tag a new version for a docs-only fix unless the release asset changed.

## Dependency maintenance

Dependabot opens PRs for GitHub Actions and npm. Handling policy:

- **Never merge the TypeScript 7 PR.** The 2026 toolchain (typescript-eslint, svelte-check, eslint-plugin-obsidianmd) does not support TS 7; revisit only when typescript-eslint ships TS 7.1 support.
- **Test a `@ladybugdb/wasm-core` bump with `npm run test:scale`** before merging - the wasm graph engine is exercised only at scale.
- **Dev-only dependency bumps are low risk:** `npm run release:check` is the gate; merge them when it stays green.

When the integration ecosystem moves (Datacore, Smart Connections, Breadcrumbs or the Obsidian API), re-verify the pins per the "integration pin maintenance" section in `CONTRIBUTING.md` before a release.
