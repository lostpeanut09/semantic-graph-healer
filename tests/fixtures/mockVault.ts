/**
 * Typed-graph fixture for the mock vault (pure data — deliberately no `obsidian` import).
 *
 * The obsidian-test-mocks `getFirstLinkpathDest` ignores `sourcePath`, so unit tests assert only
 * absolute-path and unique-basename resolution. Relative-link resolution is covered by the
 * test-vault/ UAT, not here.
 */
export const MOCK_VAULT_FILES: Record<string, string> = {
	'notes/alpha.md': '# Alpha\n\nLinks to [[beta]] and to [[missing-note]].\n',
	'notes/beta.md': '# Beta\n\nJust body text, no links.\n',
	'notes/gamma.md': '---\nup: "[[beta]]"\n---\n\n# Gamma\n\nA frontmatter up-link.\n',
	'notes/delta.md': '# Delta\n\nEmbeds ![[beta]].\n',
	'notes/empty.md': '# Empty\n',
	'data/plain.txt': 'Plain text, not indexed as markdown.\n',
};
