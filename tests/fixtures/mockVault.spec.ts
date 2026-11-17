import { describe, it, expect } from 'vitest';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from './mockVault';

/**
 * Six-shape typed-graph fixture. Link resolution assertions stay to absolute-path and
 * unique-basename cases: the mock's getFirstLinkpathDest ignores sourcePath, so relative-link
 * resolution is covered by the test-vault UAT instead.
 */
const app = createConfiguredApp(MOCK_VAULT_FILES);
const cacheFor = (path: string) => {
	const file = app.vault.getFileByPath(path);
	expect(file, `fixture file ${path}`).not.toBeNull();
	return app.metadataCache.getFileCache(file!);
};

describe('mockVault fixture', () => {
	it('seeds exactly six files', () => {
		expect(Object.keys(MOCK_VAULT_FILES)).toHaveLength(6);
	});

	it('alpha.md has two body links, one resolved and one dangling', () => {
		const cache = cacheFor('notes/alpha.md');
		expect(cache?.links).toHaveLength(2);
		expect(app.metadataCache.unresolvedLinks['notes/alpha.md']).toHaveProperty('missing-note');
	});

	it('gamma.md carries one frontmatter link keyed up', () => {
		const cache = cacheFor('notes/gamma.md');
		expect(cache?.frontmatterLinks).toHaveLength(1);
		expect(cache?.frontmatterLinks?.[0]?.key).toBe('up');
	});

	it('delta.md carries one embed', () => {
		const cache = cacheFor('notes/delta.md');
		expect(cache?.embeds).toHaveLength(1);
	});

	it('empty.md indexes a cache with no links', () => {
		const cache = cacheFor('notes/empty.md');
		expect(cache).not.toBeNull();
		expect(cache?.links ?? []).toHaveLength(0);
	});

	it('data/plain.txt has no metadata cache', () => {
		expect(cacheFor('data/plain.txt')).toBeNull();
	});
});
