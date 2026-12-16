import { describe, it, expect } from 'vitest';
import type { App } from 'obsidian';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';

/**
 * Integration coverage for the one path this phase exists to prove: one note's CachedMetadata
 * becomes typed edges, with the original (untrusted) linktext preserved on dangling edges.
 *
 * The mock's getFirstLinkpathDest ignores sourcePath, so assertions stay to absolute-path and
 * unique-basename resolution; relative-link resolution belongs to the test-vault/ UAT.
 */
const appFor = () => createConfiguredApp(MOCK_VAULT_FILES);
const sourceFor = () => new NativeMetadataSource(appFor());

const fileAt = (app: App, path: string) => {
	const file = app.vault.getFileByPath(path);
	if (!file) throw new Error(`fixture file ${path} is missing`);
	return file;
};

describe('NativeMetadataSource', () => {
	describe('edgesForPath', () => {
		it('typed edges', () => {
			const source = sourceFor();

			const alpha = source.edgesForPath('notes/alpha.md');
			expect(alpha.ok).toBe(true);
			if (!alpha.ok) return;
			expect(alpha.value).toHaveLength(2);
			expect(alpha.value.find((edge) => edge.target === 'notes/beta.md')).toMatchObject({
				source: 'notes/alpha.md',
				target: 'notes/beta.md',
				resolved: true,
				kind: 'explicit',
				confidence: 1.0,
				linktext: '[[beta]]',
				provenance: 'body',
			});
			const dangling = alpha.value.find((edge) => edge.target === null);
			expect(dangling).toMatchObject({
				source: 'notes/alpha.md',
				target: null,
				resolved: false,
				kind: 'explicit',
				confidence: 1.0,
				linktext: '[[missing-note]]',
				provenance: 'body',
			});
			expect(dangling?.unresolvedKind).toBeDefined();

			const gamma = source.edgesForPath('notes/gamma.md');
			expect(gamma.ok).toBe(true);
			if (!gamma.ok) return;
			expect(gamma.value).toHaveLength(1);
			expect(gamma.value[0]).toMatchObject({
				source: 'notes/gamma.md',
				target: 'notes/beta.md',
				provenance: 'frontmatter',
				provenanceKey: 'up',
				linktext: '[[beta]]',
			});

			const delta = source.edgesForPath('notes/delta.md');
			expect(delta.ok).toBe(true);
			if (!delta.ok) return;
			expect(delta.value).toHaveLength(1);
			expect(delta.value[0]).toMatchObject({
				source: 'notes/delta.md',
				provenance: 'embed',
				// `original` is stored verbatim — an embed's leading `!` is part of it.
				linktext: '![[beta]]',
			});
		});

		it('returns no edges when the cache has no link arrays', () => {
			expect(sourceFor().edgesForPath('notes/empty.md')).toEqual({ ok: true, value: [] });
		});

		it('returns no edges when getFileCache returns null', () => {
			expect(sourceFor().edgesForPath('data/plain.txt')).toEqual({ ok: true, value: [] });
		});

		it('returns not_found for a path with no file', () => {
			expect(sourceFor().edgesForPath('notes/does-not-exist.md')).toEqual({
				ok: false,
				error: { kind: 'not_found', path: 'notes/does-not-exist.md' },
			});
		});

		it('parse failure', () => {
			// Seed a malformed cache: the platform supplies `link` as a number, which the
			// edge-candidate schema at the port must reject as Result::Err — never a throw.
			const app = appFor();
			app.vault.createSync__('notes/bad.md', '');
			// Seed the cache map directly: the mock's `setCache__` re-indexes links and rejects a
			// numeric `link` before the adapter ever sees it, which would make this a fixture
			// failure rather than a boundary-validation failure. `cache__` is mock-only, so cast once.
			const mockCache = app.metadataCache as unknown as { cache__: Map<string, unknown> };
			mockCache.cache__.set('notes/bad.md', {
				links: [{ link: 42, original: 'x' }] as never,
			});
			const source = new NativeMetadataSource(app);

			let result: ReturnType<NativeMetadataSource['edgesForPath']> | undefined;
			expect(() => {
				result = source.edgesForPath('notes/bad.md');
			}).not.toThrow();
			expect(result).toBeDefined();
			if (!result) return;
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.kind).toBe('parse');
			expect(result.error).toMatchObject({ path: 'notes/bad.md' });
			if (result.error.kind !== 'parse') return;
			expect(result.error.issues.length).toBeGreaterThan(0);

			// The guard is not vacuous: a well-formed cache still yields ok (two edges).
			const good = source.edgesForPath('notes/alpha.md');
			expect(good.ok).toBe(true);
			if (good.ok) expect(good.value).toHaveLength(2);
		});

		it('returns a parse Result for a non-array links value', () => {
			// WR-07: a truthy non-array `links` value is vault-side corruption, not a programming
			// error, so the port must validate the raw cache shape and return Result::Err rather
			// than letting a TypeError escape from `.map()`.
			const app = appFor();
			app.vault.createSync__('notes/shape.md', '');
			// `cache__` is mock-only: seed the raw cache directly so the malformed value reaches
			// the adapter unmodified (`setCache__` would re-index and reject it first).
			const mockCache = app.metadataCache as unknown as { cache__: Map<string, unknown> };
			mockCache.cache__.set('notes/shape.md', { links: {} });
			const source = new NativeMetadataSource(app);

			let result: ReturnType<NativeMetadataSource['edgesForPath']> | undefined;
			expect(() => {
				result = source.edgesForPath('notes/shape.md');
			}).not.toThrow();
			expect(result).toBeDefined();
			if (!result) return;
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.kind).toBe('parse');
			expect(result.error).toMatchObject({ path: 'notes/shape.md' });
		});

		it('returns a parse Result for a null link element', () => {
			const app = appFor();
			app.vault.createSync__('notes/null-link.md', '');
			const mockCache = app.metadataCache as unknown as { cache__: Map<string, unknown> };
			mockCache.cache__.set('notes/null-link.md', { links: [null] });
			const source = new NativeMetadataSource(app);

			let result: ReturnType<NativeMetadataSource['edgesForPath']> | undefined;
			expect(() => {
				result = source.edgesForPath('notes/null-link.md');
			}).not.toThrow();
			expect(result).toBeDefined();
			if (!result) return;
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.kind).toBe('parse');
		});
	});

	describe('factsForPath', () => {
		/** `cache__` is mock-only: seed the raw cache so the adapter sees exactly these facts. */
		const seedCache = (app: App, path: string, cache: Record<string, unknown>) => {
			const mockCache = app.metadataCache as unknown as { cache__: Map<string, unknown> };
			mockCache.cache__.set(path, cache);
		};

		it('returns name, folder, mtime and sanitized facts for an indexed file', () => {
			const app = appFor();
			seedCache(app, 'notes/alpha.md', {
				tags: [{ tag: '#inline/b' }, { tag: '#inline/a' }, { tag: '#inline/a' }],
				frontmatter: { aliases: ['a', 'b'], apiKey: 'sk-test', title: 'Alpha' },
			});
			const result = new NativeMetadataSource(app).factsForPath('notes/alpha.md');
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value).toMatchObject({ path: 'notes/alpha.md', name: 'alpha', folder: 'notes' });
			expect(typeof result.value.mtime).toBe('number');
			expect(result.value.tags).toEqual(['inline/a', 'inline/b']);
			expect(result.value.frontmatter.multiValueKeys).toEqual([{ key: 'aliases', values: ['a', 'b'] }]);
			expect(result.value.frontmatter.scalars).toMatchObject({ apiKey: '[redacted]', title: 'Alpha' });
			// T-05-10: the raw secret never leaves the adapter.
			expect(JSON.stringify(result.value)).not.toContain('sk-test');
		});

		it('carries heading names from the same validated cache read, bounded and redacted', () => {
		const app = appFor();
		seedCache(app, 'notes/alpha.md', {
			frontmatter: { title: 'Alpha' },
			headings: [
				{ heading: 'Alpha', level: 1 },
				{ heading: 'OAuth token: sk-live-12345', level: 2 },
				{ heading: 'x'.repeat(400), level: 2 },
				...Array.from({ length: 60 }, (_, i) => ({ heading: `H${i}`, level: 3 })),
			],
		});
		const result = new NativeMetadataSource(app).factsForPath('notes/alpha.md');
		if (!result.ok) throw new Error('expected facts');
		expect(result.value.headings).toHaveLength(50);
		expect(result.value.headings[0]).toBe('Alpha');
		expect(result.value.headings[1]).toBe('OAuth token: [redacted]');
		expect(result.value.headings[2]).toHaveLength(200);
		expect(JSON.stringify(result.value)).not.toContain('sk-live-12345');
	});

	it('drops malformed heading entries per-entry without failing the facts read', () => {
		const app = appFor();
		seedCache(app, 'notes/alpha.md', {
			headings: [
				{ heading: 'Kept', level: 1 },
				{ heading: 42, level: 1 },
				{ heading: 'Negative level', level: -2 },
				null,
				'not an entry',
				{ heading: 'Sibling kept', level: 2 },
			],
		});
		const result = new NativeMetadataSource(app).factsForPath('notes/alpha.md');
		if (!result.ok) throw new Error('expected facts');
		expect(result.value.headings).toEqual(['Kept', 'Sibling kept']);
	});

	it('returns empty headings for a cache without headings', () => {
		const result = sourceFor().factsForPath('data/plain.txt');
		if (!result.ok) throw new Error('expected facts');
		expect(result.value.headings).toEqual([]);
	});

	it('merges frontmatter tags with inline tags', () => {
			const app = appFor();
			seedCache(app, 'notes/beta.md', {
				tags: [{ tag: '#shared' }],
				frontmatter: { tags: ['#fm-zone', 'shared', '#second'] },
			});
			const result = new NativeMetadataSource(app).factsForPath('notes/beta.md');
			if (!result.ok) throw new Error('expected facts');
			expect(result.value.tags).toEqual(['fm-zone', 'second', 'shared']);
		});

		it('returns an empty folder for a vault-root note (WR-02)', () => {
			const app = appFor();
			app.vault.createSync__('root-note.md', '');
			const result = new NativeMetadataSource(app).factsForPath('root-note.md');
			if (!result.ok) throw new Error('expected facts');
			// The root folder's path is '/', not '': the adapter normalizes it so
			// levelOf sees depth 0 rather than 2.
			expect(result.value.folder).toBe('');
		});

		it('returns a parse Result for a malformed tags entry (IN-06)', () => {
			const app = appFor();
			seedCache(app, 'notes/alpha.md', { tags: [null] });
			const result = new NativeMetadataSource(app).factsForPath('notes/alpha.md');
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.kind).toBe('parse');
		});

		it('returns not_found for a path with no file', () => {
			expect(sourceFor().factsForPath('notes/does-not-exist.md')).toEqual({
				ok: false,
				error: { kind: 'not_found', path: 'notes/does-not-exist.md' },
			});
		});

		it('returns empty facts for a file with no metadata cache', () => {
			const result = sourceFor().factsForPath('data/plain.txt');
			if (!result.ok) throw new Error('expected facts');
			expect(result.value).toMatchObject({
				path: 'data/plain.txt',
				name: 'plain',
				folder: 'data',
				tags: [],
			});
			expect(result.value.frontmatter.multiValueKeys).toEqual([]);
			expect(Object.keys(result.value.frontmatter.scalars)).toEqual([]);
			expect(typeof result.value.mtime).toBe('number');
		});
	});

	describe('dirty set', () => {
		const started = () => {
			const app = appFor();
			const source = new NativeMetadataSource(app);
			source.start();
			return { app, source };
		};

		it('dirty set stays empty before setLayoutReady__', () => {
			const { app, source } = started();
			expect(source.dirtyPaths.size).toBe(0);
			// Pitfall P9: `create` fires for every file on vault load, so handlers must be
			// registered inside onLayoutReady — a pre-ready create must not mark anything.
			app.vault.createSync__('notes/new.md', '');
			expect(source.dirtyPaths.size).toBe(0);
		});

		it('dirty set gains a path on create after setLayoutReady__', () => {
			const { app, source } = started();
			app.workspace.setLayoutReady__();
			expect(source.dirtyPaths.size).toBe(0);
			app.vault.createSync__('notes/new.md', '');
			expect(source.dirtyPaths.has('notes/new.md')).toBe(true);
		});

		it('dirty set swaps old and new paths on rename', async () => {
			const { app, source } = started();
			app.workspace.setLayoutReady__();
			await app.vault.rename(fileAt(app, 'notes/alpha.md'), 'notes/renamed.md');
			expect(source.dirtyPaths.has('notes/alpha.md')).toBe(false);
			expect(source.dirtyPaths.has('notes/renamed.md')).toBe(true);
		});

		it('dirty set drops a path on delete', async () => {
			const { app, source } = started();
			app.workspace.setLayoutReady__();
			const file = app.vault.createSync__('notes/gone.md', '');
			expect(source.dirtyPaths.has('notes/gone.md')).toBe(true);
			// FileManager routes to Vault.trash, which fires the same vault `delete` event.
			await app.fileManager.trashFile(file);
			// The vault event marks the path for reconciliation; metadataCache `deleted`
			// (driven explicitly — the mock never fires it) is what clears it.
			expect(source.dirtyPaths.has('notes/gone.md')).toBe(true);
			app.metadataCache.trigger('deleted', file, null);
			expect(source.dirtyPaths.has('notes/gone.md')).toBe(false);
		});

		it('dirty set gains a path from resolve and resolved', () => {
			const { app, source } = started();
			app.workspace.setLayoutReady__();

			app.metadataCache.trigger('resolve', fileAt(app, 'notes/beta.md'));
			expect(source.dirtyPaths.has('notes/beta.md')).toBe(true);

			// A path read while its links were still dangling sits in pendingResolve.
			const pending = app.vault.createSync__('notes/pending.md', 'Links to [[beta]].');
			app.metadataCache.trigger('deleted', pending, null);
			expect(source.dirtyPaths.has('notes/pending.md')).toBe(false);
			// `resolved` is the batch-completion barrier: it re-adds pending paths.
			app.metadataCache.trigger('resolved');
			expect(source.dirtyPaths.has('notes/pending.md')).toBe(true);
			// The pending set is then empty, so a later barrier cannot resurrect the path.
			app.metadataCache.trigger('deleted', pending, null);
			app.metadataCache.trigger('resolved');
			expect(source.dirtyPaths.has('notes/pending.md')).toBe(false);
		});
	});

	describe('drainDirtyPaths', () => {
		const started = () => {
			const app = appFor();
			const source = new NativeMetadataSource(app);
			source.start();
			app.workspace.setLayoutReady__();
			return { app, source };
		};

		it('returns the dirty paths once and clears the set', () => {
			const { app, source } = started();
			app.vault.createSync__('notes/drained.md', '');
			app.vault.trigger('modify', fileAt(app, 'notes/beta.md'));
			expect(source.dirtyPaths.has('notes/drained.md')).toBe(true);
			expect(source.dirtyPaths.has('notes/beta.md')).toBe(true);

			const drained = source.drainDirtyPaths();
			expect(drained).toContain('notes/drained.md');
			expect(drained).toContain('notes/beta.md');
			expect(source.dirtyPaths.size).toBe(0);
			expect(source.drainDirtyPaths()).toEqual([]);
		});

		it('returns the new path after a rename and never the old one', async () => {
			const { app, source } = started();
			source.drainDirtyPaths();
			await app.vault.rename(fileAt(app, 'notes/alpha.md'), 'notes/renamed.md');

			const drained = source.drainDirtyPaths();
			expect(drained).toContain('notes/renamed.md');
			expect(drained).not.toContain('notes/alpha.md');
		});

		it('returns a deleted path', async () => {
			const { app, source } = started();
			source.drainDirtyPaths();
			const file = app.vault.createSync__('notes/deleted.md', '');
			source.drainDirtyPaths();
			await app.fileManager.trashFile(file);

			expect(source.drainDirtyPaths()).toContain('notes/deleted.md');
		});

		it('re-adds pending paths at the resolved barrier before the next drain', () => {
			const { app, source } = started();
			app.vault.createSync__('notes/pending.md', 'Links to [[beta]].');
			source.drainDirtyPaths();

			app.metadataCache.trigger('resolved');

			expect(source.drainDirtyPaths()).toEqual(['notes/pending.md']);
		});
	});
});
