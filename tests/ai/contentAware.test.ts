import { describe, expect, it } from 'vitest';
import {
	EXCERPT_MAX_BYTES,
	EXCERPT_MAX_CHARS,
	buildContextText,
	buildEmbeddingText,
	contentHashFor,
	excerptFor,
	type ExcerptReader,
} from '../../src/ai/contentAware';
import { embeddingKey } from '../../src/ai/embeddingCache';
import { contentDigestHex } from '../../src/model/hash';
import type { NoteFacts } from '../../src/model/noteFacts';
import { createVaultReadSpy } from './fakeTransport';

/**
 * Candidate-scoped excerpts: a body read happens only for a path a caller
 * explicitly requests, behind a size gate, bounded to 2000 chars and
 * secret-redacted before any text reaches a provider or a cache key.
 */

function factsFor(path: string, headings: readonly string[] = []): NoteFacts {
	const name = path.split('/').pop()?.replace(/\.md$/, '') ?? path;
	return {
		path,
		name,
		folder: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
		tags: [],
		headings,
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 0,
	};
}

/** A reader backed by the vault-read spy: every body read is counted per path. */
function spyReader(
	bodies: Readonly<Record<string, string>>,
	sizes: Readonly<Record<string, number>> = {},
): { reader: ExcerptReader; spy: ReturnType<typeof createVaultReadSpy> } {
	const spy = createVaultReadSpy({
		cachedRead: async (path: string): Promise<string> => bodies[path] ?? '',
	});
	const reader: ExcerptReader = {
		sizeOf: (path) => sizes[path] ?? (bodies[path] === undefined ? null : bodies[path].length),
		read: (path) => spy.cachedRead(path),
	};
	return { reader, spy };
}

describe('excerptFor', () => {
	it('reads exactly the requested path and bounds the excerpt to 2000 chars', async () => {
		const { reader, spy } = spyReader({
			'notes/a.md': 'x'.repeat(5000),
			'notes/b.md': 'secret body b',
			'notes/c.md': 'secret body c',
		});
		const result = await excerptFor(reader, 'notes/a.md');
		expect(result.kind).toBe('ok');
		if (result.kind !== 'ok') return;
		expect(result.text).toHaveLength(EXCERPT_MAX_CHARS);
		expect(result.contentHash).toBe(contentDigestHex(result.text));
		expect(spy.countFor('notes/a.md')).toBe(1);
		expect(spy.countFor('notes/b.md')).toBe(0);
		expect(spy.countFor('notes/c.md')).toBe(0);
		expect(spy.totalReads()).toBe(1);
	});

	it('skips an oversized file without reading its body', async () => {
		const { reader, spy } = spyReader(
			{ 'notes/big.md': 'body' },
			{ 'notes/big.md': EXCERPT_MAX_BYTES + 1 },
		);
		const result = await excerptFor(reader, 'notes/big.md');
		expect(result).toEqual({ kind: 'skipped-oversized', path: 'notes/big.md' });
		expect(spy.totalReads()).toBe(0);
	});

	it('redacts secret-shaped assignments and leaves ordinary prose untouched', async () => {
		const { reader } = spyReader({
			'notes/a.md':
				'Config: apiKey=sk-123 token: abc secret = xyz password: hunter2. Discuss token rotation in general.',
		});
		const result = await excerptFor(reader, 'notes/a.md');
		if (result.kind !== 'ok') throw new Error('expected excerpt');
		expect(result.text).toBe(
			'Config: apiKey=[redacted] token: [redacted] secret = [redacted] password: [redacted] Discuss token rotation in general.',
		);
	});

	it('returns a typed unavailable result for a missing file without reading', async () => {
		const { reader, spy } = spyReader({});
		const result = await excerptFor(reader, 'notes/missing.md');
		expect(result.kind).toBe('unavailable');
		if (result.kind !== 'unavailable') return;
		expect(result.path).toBe('notes/missing.md');
		expect(spy.totalReads()).toBe(0);
	});

	it('returns a typed unavailable result when the reader fails, never throwing', async () => {
		const reader: ExcerptReader = {
			sizeOf: () => 10,
			read: async () => {
				throw new Error('boom');
			},
		};
		await expect(excerptFor(reader, 'notes/a.md')).resolves.toMatchObject({
			kind: 'unavailable',
			path: 'notes/a.md',
		});
	});
});

describe('buildEmbeddingText', () => {
	it('joins heading names and the excerpt deterministically', () => {
		const facts = factsFor('notes/a.md', ['Alpha', 'Beta']);
		const built = buildEmbeddingText(facts, 'body text');
		expect(built.text).toBe('Alpha\nBeta\nbody text');
		expect(buildEmbeddingText(facts, 'body text')).toEqual(built);
	});

	it('degrades to headings-only text when the excerpt is empty or unavailable', () => {
		const facts = factsFor('notes/a.md', ['Alpha', 'Beta']);
		expect(buildEmbeddingText(facts, '').text).toBe('Alpha\nBeta');
		expect(buildEmbeddingText(undefined, '').text).toBe('');
		expect(buildEmbeddingText(factsFor('notes/a.md'), '').text).toBe('a');
	});

	it('hashes the joined text so the cache key is stable per text and changes with it', () => {
		const facts = factsFor('notes/a.md', ['Alpha']);
		const one = buildEmbeddingText(facts, 'body one');
		const two = buildEmbeddingText(facts, 'body two');
		expect(one.contentHash).toBe(contentHashFor(one.text));
		expect(one.contentHash).toBe(embeddingKey('model-x', one.text).split(':')[1]);
		expect(one.contentHash).not.toBe(two.contentHash);
		// Same text under the same model is the same cache key.
		expect(embeddingKey('model-x', one.text)).toBe(
			`model-x:${buildEmbeddingText(facts, 'body one').contentHash}`,
		);
	});

	it('redacts and bounds a raw excerpt passed straight to the builder', () => {
		const built = buildEmbeddingText(factsFor('notes/a.md', []), `token: abc ${'y'.repeat(3000)}`);
		expect(built.text).not.toContain('abc');
		expect(built.text).toContain('[redacted]');
		expect(built.text.length).toBeLessThanOrEqual(EXCERPT_MAX_CHARS + 64);
	});
});

describe('buildContextText', () => {
	it('names the note, its headings and the bounded excerpt for tribunal context', () => {
		const facts = factsFor('notes/a.md', ['Alpha']);
		const context = buildContextText(facts, 'body text');
		expect(context).toContain('a');
		expect(context).toContain('Alpha');
		expect(context).toContain('body text');
		expect(buildContextText(undefined, '')).toBe('');
	});
});
