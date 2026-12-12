/**
 * Placeholder for the structural cache - RED phase only.
 * Evicts by insertion order (the old project's BoundedMap defect), ignores the
 * byte cap and the eviction callback. The real implementation lands in GREEN.
 */
export class LruCache<K, V> {
	private readonly map = new Map<K, V>();

	constructor(
		private readonly options: {
			maxEntries: number;
			maxBytes: number;
			sizeOf: (value: V) => number;
			onEvict?: (key: K, value: V) => void;
		},
	) {}

	get(key: K): V | undefined {
		return this.map.get(key);
	}

	set(key: K, value: V): void {
		this.map.set(key, value);
		while (this.map.size > this.options.maxEntries) {
			const oldest = this.map.keys().next().value as K;
			this.map.delete(oldest);
		}
	}

	has(key: K): boolean {
		return this.map.has(key);
	}

	get size(): number {
		return this.map.size;
	}
}
