import { describe, expect, it } from 'vitest';
import { LruCache } from '../../src/infra/lruCache';

const chars = (value: string) => value.length;

describe('LruCache', () => {
	it('refreshes recency on get so the least-recently-used entry is evicted first', () => {
		const cache = new LruCache<string, string>({ maxEntries: 2, maxBytes: 100, sizeOf: chars });

		cache.set('a', 'aa');
		cache.set('b', 'bb');
		// Without delete+set on get, 'a' stays oldest and is evicted next - the old
		// project's insertion-order BoundedMap defect (PITFALLS Class 2).
		expect(cache.get('a')).toBe('aa');
		cache.set('c', 'cc');

		expect(cache.has('a')).toBe(true);
		expect(cache.has('c')).toBe(true);
		expect(cache.has('b')).toBe(false);
	});

	it('evicts the oldest entry when maxEntries is exceeded', () => {
		const cache = new LruCache<string, string>({ maxEntries: 2, maxBytes: 100, sizeOf: chars });

		cache.set('a', 'aa');
		cache.set('b', 'bb');
		cache.set('c', 'cc');

		expect(cache.size).toBe(2);
		expect(cache.has('a')).toBe(false);
		expect(cache.has('b')).toBe(true);
		expect(cache.has('c')).toBe(true);
	});

	it('evicts until the tracked byte total is under maxBytes', () => {
		const cache = new LruCache<string, string>({ maxEntries: 10, maxBytes: 10, sizeOf: chars });

		cache.set('a', '123456'); // 6 bytes - under the cap
		expect(cache.has('a')).toBe(true);

		cache.set('b', '123456'); // 12 bytes -> evict 'a'
		expect(cache.has('a')).toBe(false);
		expect(cache.has('b')).toBe(true);

		cache.set('c', '123456'); // 12 bytes -> evict 'b'
		expect(cache.has('b')).toBe(false);
		expect(cache.has('c')).toBe(true);
		expect(cache.size).toBe(1);
	});

	it('inserts then immediately evicts a value larger than maxBytes', () => {
		const evicted: Array<[string, string]> = [];
		const cache = new LruCache<string, string>({
			maxEntries: 10,
			maxBytes: 5,
			sizeOf: chars,
			onEvict: (key, value) => evicted.push([key, value]),
		});

		cache.set('big', '123456');

		expect(cache.size).toBe(0);
		expect(cache.has('big')).toBe(false);
		expect(evicted).toEqual([['big', '123456']]);
	});

	it('adjusts byte accounting exactly once when replacing a key', () => {
		const evicted: string[] = [];
		const cache = new LruCache<string, string>({
			maxEntries: 10,
			maxBytes: 12,
			sizeOf: chars,
			onEvict: (key) => evicted.push(key),
		});

		cache.set('k', '123456'); // 6 bytes
		cache.set('k', '12'); // replacement: 2 bytes, not 6+2
		expect(cache.get('k')).toBe('12');
		expect(cache.size).toBe(1);
		expect(evicted).toEqual([]);

		// 2 + 9 = 11 <= 12 keeps k; leaked accounting (8 + 9 = 17) would evict it.
		cache.set('other', '123456789');
		expect(cache.has('k')).toBe(true);
		expect(cache.has('other')).toBe(true);
	});

	it('reports each eviction with its key and value, and never a replacement', () => {
		const evicted: Array<[string, string]> = [];
		const cache = new LruCache<string, string>({
			maxEntries: 1,
			maxBytes: 100,
			sizeOf: chars,
			onEvict: (key, value) => evicted.push([key, value]),
		});

		cache.set('a', 'aa');
		cache.set('a', 'bb'); // replacement - must not fire onEvict
		expect(evicted).toEqual([]);

		cache.set('b', 'bb'); // evicts 'a' with its current value
		expect(evicted).toEqual([['a', 'bb']]);

		cache.set('c', 'cc'); // evicts 'b'
		expect(evicted).toEqual([
			['a', 'bb'],
			['b', 'bb'],
		]);
	});

	it('returns undefined and keeps the size unchanged for a missing key', () => {
		const cache = new LruCache<string, string>({ maxEntries: 2, maxBytes: 100, sizeOf: chars });

		cache.set('a', 'aa');

		expect(cache.get('missing')).toBeUndefined();
		expect(cache.size).toBe(1);
	});
});
