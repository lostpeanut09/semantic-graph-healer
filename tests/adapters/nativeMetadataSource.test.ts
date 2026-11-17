import { describe, it, expect } from 'vitest';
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
const sourceFor = () => new NativeMetadataSource(createConfiguredApp(MOCK_VAULT_FILES));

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
	});
});
