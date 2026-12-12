/**
 * Bounded LRU cache with byte accounting, backing the structural cache
 * (04-CONTEXT locked decision: 500 entries / ~32 MB soft cap; 04-RESEARCH
 * "Don't Hand-Roll - budget-justified exceptions"). `lru-cache` costs 18.3 KB
 * measured and cannot fit the worker's bundle headroom, so the eviction contract
 * is carried by this ~60-line implementation and its exhaustive tests instead.
 *
 * `get` re-inserts the hit so eviction is least-recently-used, never insertion
 * order - the old project's `BoundedMap` Class 2 defect (04-RESEARCH Pitfall 8).
 */
export class LruCache<K, V> {
	private readonly map = new Map<K, { value: V; bytes: number }>();
	private bytes = 0;

	constructor(
		private readonly options: {
			maxEntries: number;
			maxBytes: number;
			sizeOf: (value: V) => number;
			onEvict?: (key: K, value: V) => void;
		},
	) {}

	get(key: K): V | undefined {
		const hit = this.map.get(key);
		if (!hit) return undefined;
		// delete + set moves the key to the end: most recently used.
		this.map.delete(key);
		this.map.set(key, hit);
		return hit.value;
	}

	set(key: K, value: V): void {
		const existing = this.map.get(key);
		if (existing) {
			// A replacement adjusts the byte total exactly once and is not an eviction.
			this.bytes -= existing.bytes;
			this.map.delete(key);
		}
		const bytes = this.options.sizeOf(value);
		this.map.set(key, { value, bytes });
		this.bytes += bytes;
		// Evict the oldest entries until both bounds hold (an oversized value
		// evicts itself immediately).
		while (this.map.size > this.options.maxEntries || this.bytes > this.options.maxBytes) {
			const oldest = this.map.entries().next();
			if (oldest.done) break;
			const [oldestKey, entry] = oldest.value;
			this.map.delete(oldestKey);
			this.bytes -= entry.bytes;
			this.options.onEvict?.(oldestKey, entry.value);
		}
	}

	has(key: K): boolean {
		return this.map.has(key);
	}

	/** Removes `key` and its byte count; returns whether it was present. */
	delete(key: K): boolean {
		const entry = this.map.get(key);
		if (!entry) return false;
		this.map.delete(key);
		this.bytes -= entry.bytes;
		return true;
	}

	get size(): number {
		return this.map.size;
	}
}
