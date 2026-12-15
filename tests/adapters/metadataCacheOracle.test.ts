import { describe, expect, it } from 'vitest';
import {
	MetadataCacheOracle,
	type CachedMetadataLike,
	type MetadataCacheLike,
} from '../../src/adapters/metadataCacheOracle';
import type { RepairStep } from '../../src/core/repair/repairPlan';

/** A controllable metadata cache: cached values per path plus the changed listeners. */
class FakeCache implements MetadataCacheLike<number> {
	private readonly caches = new Map<string, CachedMetadataLike>();
	private readonly listeners = new Map<number, (file: { path: string }) => void>();
	private nextRef = 1;

	set(path: string, cache: CachedMetadataLike | null): void {
		if (cache === null) this.caches.delete(path);
		else this.caches.set(path, cache);
	}

	getFileCache(path: string): CachedMetadataLike | null {
		return this.caches.get(path) ?? null;
	}

	on(_name: 'changed', callback: (file: { path: string }) => void): number {
		const ref = this.nextRef++;
		this.listeners.set(ref, callback);
		return ref;
	}

	offref(ref: number): void {
		this.listeners.delete(ref);
	}

	emitChanged(path: string): void {
		for (const listener of [...this.listeners.values()]) listener({ path });
	}

	get listenerCount(): number {
		return this.listeners.size;
	}
}

const appendStep: RepairStep = { kind: 'append-link', file: 'A.md', linktext: 'B' };
const removeStep: RepairStep = {
	kind: 'body-link-remove',
	file: 'A.md',
	linktext: 'B',
	predicate: 'body-holds-token',
};

const parsedWithB: CachedMetadataLike = {
	frontmatter: { up: '[[B]]' },
	links: [{ link: 'B', original: '[[B]]' }],
};

describe('MetadataCacheOracle', () => {
	it('answers ok without waiting when the cache already shows the link', async () => {
		const cache = new FakeCache();
		cache.set('A.md', parsedWithB);
		const oracle = new MetadataCacheOracle(cache);

		await expect(oracle.verify('A.md', 'body [[B]]\n', appendStep)).resolves.toBe('ok');
		expect(cache.listenerCount).toBe(0);
	});

	it('waits for the changed event, then accepts the parsed cache and unsubscribes', async () => {
		const cache = new FakeCache();
		cache.set('A.md', { frontmatter: {} });
		const oracle = new MetadataCacheOracle(cache);

		const verdict = oracle.verify('A.md', 'body [[B]]\n', appendStep);
		cache.set('A.md', parsedWithB);
		cache.emitChanged('A.md');

		await expect(verdict).resolves.toBe('ok');
		expect(cache.listenerCount).toBe(0);
	});

	it('matches a cached reference carrying a subpath or alias', async () => {
		const cache = new FakeCache();
		cache.set('A.md', { frontmatter: {}, links: [{ link: 'B#heading', original: '[[B#heading|shown]]' }] });
		const oracle = new MetadataCacheOracle(cache);

		await expect(oracle.verify('A.md', 'body [[B#heading|shown]]\n', appendStep)).resolves.toBe('ok');
	});

	it('reports a parse failure when the frontmatter block did not parse', async () => {
		const cache = new FakeCache();
		cache.set('A.md', { frontmatter: { up: 'x' } });
		const oracle = new MetadataCacheOracle(cache);

		const verdict = oracle.verify('A.md', '---\nup: [[B #x]]\n---\n', appendStep);
		cache.set('A.md', { frontmatter: undefined });
		cache.emitChanged('A.md');

		await expect(verdict).resolves.toBe('parse-failure');
	});

	it('times out as unverified when no change arrives, and cleans up its listener', async () => {
		const cache = new FakeCache();
		cache.set('A.md', { frontmatter: {} });
		const oracle = new MetadataCacheOracle(cache, { timeoutMs: 5 });

		await expect(oracle.verify('A.md', 'body [[B]]\n', appendStep)).resolves.toBe('unverified');
		expect(cache.listenerCount).toBe(0);
	});

	it('ignores a changed event for another path and still times out', async () => {
		const cache = new FakeCache();
		cache.set('A.md', { frontmatter: {} });
		const oracle = new MetadataCacheOracle(cache, { timeoutMs: 5 });

		const verdict = oracle.verify('A.md', 'body [[B]]\n', appendStep);
		cache.set('B.md', parsedWithB);
		cache.emitChanged('B.md');

		await expect(verdict).resolves.toBe('unverified');
	});

	it('accepts a parsed cache for a removal step', async () => {
		const cache = new FakeCache();
		cache.set('A.md', { frontmatter: {} });
		const oracle = new MetadataCacheOracle(cache);

		const verdict = oracle.verify('A.md', 'body without the link\n', removeStep);
		cache.set('A.md', { frontmatter: {} });
		cache.emitChanged('A.md');

		await expect(verdict).resolves.toBe('ok');
	});

	it('stays unverified when the change arrives but the expected link is absent', async () => {
		const cache = new FakeCache();
		cache.set('A.md', { frontmatter: {} });
		const oracle = new MetadataCacheOracle(cache);

		const verdict = oracle.verify('A.md', 'body [[B]]\n', appendStep);
		cache.set('A.md', { frontmatter: {}, links: [{ link: 'C', original: '[[C]]' }] });
		cache.emitChanged('A.md');

		await expect(verdict).resolves.toBe('unverified');
	});
});
