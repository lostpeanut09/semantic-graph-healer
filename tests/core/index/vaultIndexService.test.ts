import { describe, expect, it, vi } from 'vitest';
import { InlineGraphRunner } from '../../../src/core/index/inlineGraphRunner';
import {
	INDEX_PROGRESS_EVENT,
	INDEX_STATE_EVENT,
	type IndexState,
} from '../../../src/core/index/indexState';
import { VaultIndexService } from '../../../src/core/index/vaultIndexService';
import {
	INDEX_SCHEMA_VERSION,
	type IndexMeta,
	type IndexStore,
	type NoteIndexRow,
} from '../../../src/infra/indexedDbIndex';
import { LruCache } from '../../../src/infra/lruCache';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { err, ok, type Result } from '../../../src/model/errors';
import type { TypedEdge } from '../../../src/model/graph';
import type { IMetadataSource } from '../../../src/ports/metadataSource';
import type { GraphDelta, GraphRunner, GraphStats } from '../../../src/ports/graphEngine';

const edgeFor = (path: string): TypedEdge => ({
	source: path,
	target: 'hub.md',
	kind: 'explicit',
	confidence: 1,
	linktext: 'hub',
	provenance: 'body',
	resolved: true,
});

/** A Map-backed metadata source whose dirty set drains exactly like the adapter's. */
function createSource(paths: readonly string[]) {
	const edges = new Map(paths.map((path) => [path, [edgeFor(path)]]));
	const dirty = new Set<string>();
	const reads: string[] = [];
	const source: IMetadataSource = {
		get dirtyPaths() {
			return dirty;
		},
		edgesForPath(path) {
			reads.push(path);
			const value = edges.get(path);
			return value ? ok(value) : err({ kind: 'not_found', path });
		},
		factsForPath(path) {
			// This suite never reads facts: the same typed error a vanished file produces.
			return err({ kind: 'not_found', path });
		},
		drainDirtyPaths() {
			const drained = [...dirty];
			dirty.clear();
			return drained;
		},
	};
	return { source, dirty, reads, edges };
}

/** In-memory IndexStore exposing exactly the observations the tests assert on. */
class MemoryStore implements IndexStore {
	readonly rows = new Map<string, NoteIndexRow>();
	meta: IndexMeta | null = { schemaVersion: INDEX_SCHEMA_VERSION, analyzedAt: null };
	dropped: string[] = [];
	writtenMeta: IndexMeta[] = [];
	deleted: string[][] = [];
	clears = 0;
	statusValue: 'active' | 'disabled' | 'unavailable' = 'active';
	failPut: Error | null = null;

	get status() {
		return this.statusValue;
	}
	loadAll() {
		return Promise.resolve({ rows: [...this.rows.values()], dropped: this.dropped });
	}
	putBatch(rows: readonly NoteIndexRow[]) {
		if (this.failPut) {
			const error = this.failPut;
			this.failPut = null;
			throw error;
		}
		for (const row of rows) this.rows.set(row.path, row);
		return Promise.resolve();
	}
	deleteBatch(paths: readonly string[]) {
		this.deleted.push([...paths]);
		for (const path of paths) this.rows.delete(path);
		return Promise.resolve();
	}
	readMeta() {
		return Promise.resolve(this.meta);
	}
	writeMeta(meta: IndexMeta) {
		this.writtenMeta.push(meta);
		this.meta = meta;
		return Promise.resolve();
	}
	clear() {
		this.clears += 1;
		this.rows.clear();
		this.meta = null;
		return Promise.resolve();
	}
	close(): void {
		// In-memory: nothing to release.
	}
}

const filesFor = (paths: readonly string[]) =>
	paths.map((path, position) => ({ path, mtime: position + 1, size: 10 + position }));

const rowFor = (path: string, mtime: number, size: number): NoteIndexRow => ({
	path,
	mtime,
	size,
	updatedAt: 1,
	edges: [edgeFor(path)],
});

interface ServiceOptions {
	paths?: string[];
	source?: ReturnType<typeof createSource>;
	store?: MemoryStore | null;
	runner?: GraphRunner;
	cache?: LruCache<string, TypedEdge[]>;
	queue?: SerialQueue;
	/** `null` omits the clock so the service's own wall-clock default is exercised. */
	now?: (() => number) | null;
	progressEvery?: number;
	workerThreshold?: number;
}

/** Builds the service over real LruCache/SerialQueue/InlineGraphRunner unless overridden. */
function createService(options: ServiceOptions = {}) {
	const paths = options.paths ?? ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'];
	const source = options.source ?? createSource(paths);
	const store = options.store === undefined ? new MemoryStore() : options.store;
	const cache =
		options.cache ??
		new LruCache<string, TypedEdge[]>({
			maxEntries: 100,
			maxBytes: 100_000,
			sizeOf: (edges) => edges.length,
		});
	const queue = options.queue ?? new SerialQueue();
	const service = new VaultIndexService({
		source: source.source,
		store,
		runner: options.runner ?? new InlineGraphRunner(),
		cache,
		queue,
		files: () => filesFor(paths),
		thresholds: {
			workerThreshold: options.workerThreshold ?? 2000,
			maxBatchSize: 500,
			persistIndex: true,
		},
		...(options.now === null ? {} : { now: options.now ?? (() => 42) }),
		progressEvery: options.progressEvery,
	});
	return { service, source, store, cache, queue, paths };
}

/** Records every INDEX_PROGRESS_EVENT detail in emission order. */
function progressEvents(service: VaultIndexService): Array<{ processed: number; total: number }> {
	const events: Array<{ processed: number; total: number }> = [];
	service.addEventListener(INDEX_PROGRESS_EVENT, (event) => {
		events.push((event as CustomEvent<{ processed: number; total: number }>).detail);
	});
	return events;
}

describe('VaultIndexService whole-vault pass', () => {
	it('drains the dirty set, applies batches and publishes the completed state', async () => {
		vi.useFakeTimers();
		try {
			const { service, source, store, queue } = createService();
			if (!store) throw new Error('expected a memory store');
			for (const path of source.edges.keys()) source.dirty.add(path);
			const progress = progressEvents(service);
			const states: IndexState[] = [];
			service.addEventListener(INDEX_STATE_EVENT, (event) => {
				states.push((event as CustomEvent<IndexState>).detail);
			});

			const result = await service.runPass();

			expect(result.processed).toBe(5);
			expect(result.pruned).toBe(0);
			expect(result.changesSince).toBe(5);
			expect(service.getIndexState()).toMatchObject({
				analyzedAt: 42,
				changesSince: 5,
				progress: { processed: 5, total: 5 },
			});
			expect(progress[0]).toEqual({ processed: 0, total: 5 });
			expect(progress[progress.length - 1]).toEqual({ processed: 5, total: 5 });
			expect(states[states.length - 1]).toMatchObject({ analyzedAt: 42, changesSince: 5 });
			expect(source.dirty.size).toBe(0);

			expect(store.rows.size).toBe(0);
			await vi.advanceTimersByTimeAsync(2000);
			await queue.idle();
			expect(store.rows.size).toBe(5);
		} finally {
			vi.useRealTimers();
		}
	});

	it('processes nothing on an unchanged second pass', async () => {
		vi.useFakeTimers();
		try {
			const { service, source } = createService();
			for (const path of source.edges.keys()) source.dirty.add(path);
			await service.runPass();
			await service.flush();
			const readsAfterFirst = source.reads.length;

			const second = await service.runPass();

			expect(second).toEqual({ processed: 0, pruned: 0, changesSince: 0 });
			expect(source.reads.length).toBe(readsAfterFirst);
			expect(service.getIndexState().changesSince).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('VaultIndexService startup reconciliation', () => {
	it('prunes stored rows for files that no longer exist and publishes the count', async () => {
		vi.useFakeTimers();
		try {
			const paths = ['a.md', 'b.md'];
			const store = new MemoryStore();
			store.rows.set('gone.md', rowFor('gone.md', 1, 10));
			store.rows.set('a.md', rowFor('a.md', 1, 10));
			store.meta = { schemaVersion: INDEX_SCHEMA_VERSION, analyzedAt: 7 };
			const { service } = createService({ paths, store });

			const result = await service.start();

			expect(store.deleted.length).toBe(1);
			expect(store.deleted[0]?.[0]).toBe('gone.md');
			expect(store.deleted[0]?.length).toBe(1);
			expect(store.rows.has('gone.md')).toBe(false);
			expect(service.getIndexState().prunedCount).toBe(1);
			expect(result.pruned).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('re-processes a stored row whose fingerprint changed', async () => {
		vi.useFakeTimers();
		try {
			const paths = ['a.md', 'b.md'];
			const store = new MemoryStore();
			store.rows.set('a.md', rowFor('a.md', 999, 10));
			store.rows.set('b.md', rowFor('b.md', 2, 11));
			store.meta = { schemaVersion: INDEX_SCHEMA_VERSION, analyzedAt: 7 };
			const { service, source } = createService({ paths, store });

			await service.start();

			expect(source.reads.length).toBe(1);
			expect(source.reads[0]).toBe('a.md');
		} finally {
			vi.useRealTimers();
		}
	});

	it('rebuilds everything when the meta is missing', async () => {
		vi.useFakeTimers();
		try {
			const paths = ['a.md', 'b.md'];
			const store = new MemoryStore();
			store.rows.set('a.md', rowFor('a.md', 1, 10));
			store.meta = null;
			const { service, source } = createService({ paths, store });

			await service.start();

			expect(store.clears).toBe(1);
			expect(source.reads.length).toBe(2);
			expect(service.getIndexState().prunedCount).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('rebuilds everything when the stored schema version does not match', async () => {
		vi.useFakeTimers();
		try {
			const paths = ['a.md'];
			const store = new MemoryStore();
			store.rows.set('a.md', rowFor('a.md', 1, 10));
			store.meta = { schemaVersion: INDEX_SCHEMA_VERSION + 1, analyzedAt: 7 };
			const { service, source } = createService({ paths, store });

			await service.start();

			expect(store.clears).toBe(1);
			expect(source.reads.length).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('replays matching persisted rows into the runner before the pass', async () => {
		vi.useFakeTimers();
		try {
			const paths = ['a.md', 'b.md', 'c.md'];
			const store = new MemoryStore();
			store.rows.set('a.md', rowFor('a.md', 1, 10));
			store.rows.set('b.md', rowFor('b.md', 2, 11));
			store.meta = { schemaVersion: INDEX_SCHEMA_VERSION, analyzedAt: 7 };
			const inline = new InlineGraphRunner();
			const deltas: GraphDelta[] = [];
			const runner: GraphRunner = {
				applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
					deltas.push(delta);
					return inline.applyDelta(delta);
				},
				stats: () => inline.stats(),
				applyFacts: (notes) => inline.applyFacts(notes),
				detect: (options) => inline.detect(options),
				analyze: (options) => inline.analyze(options),
				dispose: () => inline.dispose(),
			};
			const { service } = createService({ paths, store, runner });

			await service.start();

			// First the persisted graph (both matching rows), then only the changed c.md.
			expect(deltas[0]?.upserts.map(({ path }) => path)).toEqual(['a.md', 'b.md']);
			expect(deltas.slice(1).flatMap((delta) => delta.upserts.map(({ path }) => path))).toEqual(['c.md']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('rebuilds only rows the store reported as dropped', async () => {
		vi.useFakeTimers();
		try {
			const paths = ['a.md', 'b.md', 'c.md'];
			const store = new MemoryStore();
			paths.forEach((path, position) => store.rows.set(path, rowFor(path, position + 1, 10 + position)));
			store.dropped = ['a.md'];
			store.meta = { schemaVersion: INDEX_SCHEMA_VERSION, analyzedAt: 7 };
			const { service, source } = createService({ paths, store });

			await service.start();

			expect(source.reads.length).toBe(1);
			expect(source.reads[0]).toBe('a.md');
		} finally {
			vi.useRealTimers();
		}
	});

	it('processes every file when the store is unavailable and reports persistence disabled', async () => {
		vi.useFakeTimers();
		try {
			const paths = ['a.md', 'b.md'];
			const { service, source } = createService({ paths, store: null });

			const result = await service.start();

			expect(service.getIndexState().persistence).toBe('disabled');
			expect(result.processed).toBe(2);
			expect(source.reads.length).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stamps analyzedAt from the wall clock when no clock is injected', async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
			const { service, source } = createService({ now: null });
			for (const path of source.edges.keys()) source.dirty.add(path);

			await service.runPass();

			expect(service.getIndexState().analyzedAt).toBe(Date.parse('2026-01-02T03:04:05.000Z'));
		} finally {
			vi.useRealTimers();
		}
	});

	it('publishes the worker mode derived from the file count and threshold', async () => {
		vi.useFakeTimers();
		try {
			const { service } = createService({ paths: ['a.md'], workerThreshold: 1 });

			await service.start();

			expect(service.getIndexState().workerMode).toBe('worker');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('VaultIndexService invalidation and persistence', () => {
	it('drops the cache entry only after 500 ms, re-queues the path and drains it', async () => {
		vi.useFakeTimers();
		try {
			const { service, source, cache } = createService();
			for (const path of source.edges.keys()) source.dirty.add(path);
			await service.runPass();
			expect(cache.has('a.md')).toBe(true);

			service.invalidate('a.md');
			await vi.advanceTimersByTimeAsync(499);
			expect(cache.has('a.md')).toBe(true);

			await vi.advanceTimersByTimeAsync(1);

			// The debounced flush drops the entry, re-queues the path and a follow-up
			// pass drains it - re-reading a.md for the second time.
			await vi.waitFor(() =>
				expect(source.reads.filter((path) => path === 'a.md').length).toBe(2),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('re-extracts a dirty path and applies its new edges instead of the cached ones', async () => {
		vi.useFakeTimers();
		try {
			const inline = new InlineGraphRunner();
			const deltas: GraphDelta[] = [];
			const runner: GraphRunner = {
				applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
					deltas.push(delta);
					return inline.applyDelta(delta);
				},
				stats: () => inline.stats(),
				applyFacts: (notes) => inline.applyFacts(notes),
				detect: (options) => inline.detect(options),
				analyze: (options) => inline.analyze(options),
				dispose: () => inline.dispose(),
			};
			const { service, source } = createService({ runner });
			for (const path of source.edges.keys()) source.dirty.add(path);
			await service.runPass();
			expect(source.reads.length).toBe(5);

			const changed = { ...edgeFor('a.md'), target: 'c.md' };
			source.edges.set('a.md', [changed]);
			source.dirty.add('a.md');
			await service.runPass();

			// The dirty path bypassed the cache: exactly one new read, with the new edges applied.
			expect(source.reads.length).toBe(6);
			expect(source.reads[5]).toBe('a.md');
			const reapplied = deltas
				.slice(1)
				.flatMap((delta) => delta.upserts)
				.filter(({ path }) => path === 'a.md');
			expect(reapplied).toEqual([{ path: 'a.md', edges: [changed] }]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('drops the cached entry when a dirty path reports not_found', async () => {
		vi.useFakeTimers();
		try {
			const { service, source, cache } = createService();
			for (const path of source.edges.keys()) source.dirty.add(path);
			await service.runPass();
			expect(cache.has('a.md')).toBe(true);

			source.edges.delete('a.md');
			source.dirty.add('a.md');
			await service.runPass();

			// The dirty path was never served from the cache (one fresh read)...
			expect(source.reads.filter((path) => path === 'a.md').length).toBe(2);
			// ...and its not_found extraction evicted the entry.
			expect(cache.has('a.md')).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('never overlaps passes when invalidations arrive during one', async () => {
		vi.useFakeTimers();
		try {
			const paths = Array.from({ length: 120 }, (_, position) => `notes/${position}.md`);
			const inline = new InlineGraphRunner();
			let active = 0;
			let maxActive = 0;
			const runner: GraphRunner = {
				async applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
					active += 1;
					maxActive = Math.max(maxActive, active);
					await Promise.resolve();
					active -= 1;
					return inline.applyDelta(delta);
				},
				stats: () => inline.stats(),
				applyFacts: (notes) => inline.applyFacts(notes),
				detect: (options) => inline.detect(options),
				analyze: (options) => inline.analyze(options),
				dispose: () => inline.dispose(),
			};
			const { service, source } = createService({ paths, runner });
			for (const path of source.edges.keys()) source.dirty.add(path);

			// Invalidate mid-pass: the debounce fires while the first pass is still running.
			const running = service.runPass();
			service.invalidate('notes/0.md');
			await vi.advanceTimersByTimeAsync(500);
			await running;

			// One follow-up pass drains the re-queued path (its second read), never two at once.
			await vi.waitFor(() =>
				expect(source.reads.filter((path) => path === 'notes/0.md').length).toBe(2),
			);
			expect(maxActive).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('serializes exclusive work with passes', async () => {
		const events: string[] = [];
		const inline = new InlineGraphRunner();
		const runner: GraphRunner = {
			async applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
				events.push('pass:start');
				await Promise.resolve();
				events.push('pass:end');
				return inline.applyDelta(delta);
			},
			stats: () => inline.stats(),
			applyFacts: (notes) => inline.applyFacts(notes),
			detect: (options) => inline.detect(options),
			analyze: (options) => inline.analyze(options),
			dispose: () => inline.dispose(),
		};
		const { service, source } = createService({ paths: ['a.md'], runner });
		source.dirty.add('a.md');

		const pass = service.runPass();
		// Queued behind the pass: without serialization it would land between
		// pass:start and pass:end, where the runner awaits.
		const exclusive = service.runExclusive(async () => {
			events.push('exclusive');
		});
		await Promise.all([pass, exclusive]);

		expect(events).toEqual(['pass:start', 'pass:end', 'exclusive']);
	});

	it('hands detection each invalidated path exactly once', () => {
		vi.useFakeTimers();
		try {
			const { service } = createService();
			service.invalidate('a.md');
			service.invalidate('b.md');
			service.invalidate('a.md');

			expect(service.drainChangedPaths()).toEqual(['a.md', 'b.md']);
			expect(service.drainChangedPaths()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('writes rows 2 s after the pass and not before', async () => {
		vi.useFakeTimers();
		try {
			const { service, source, store, queue } = createService();
			if (!store) throw new Error('expected a memory store');
			for (const path of source.edges.keys()) source.dirty.add(path);
			await service.runPass();

			await vi.advanceTimersByTimeAsync(1999);
			await queue.idle();
			expect(store.rows.size).toBe(0);

			await vi.advanceTimersByTimeAsync(1);
			await queue.idle();
			expect(store.rows.size).toBe(5);
			expect(store.writtenMeta[store.writtenMeta.length - 1]?.analyzedAt).toBe(42);
		} finally {
			vi.useRealTimers();
		}
	});

	it('persists deletions alongside the upserts', async () => {
		vi.useFakeTimers();
		try {
			const { service, source, store } = createService();
			if (!store) throw new Error('expected a memory store');
			for (const path of source.edges.keys()) source.dirty.add(path);
			await service.runPass();
			await service.flush();
			expect(store.rows.size).toBe(5);

			// a.md disappears from the graph: the next pass sees not_found and deletes it.
			source.edges.delete('a.md');
			source.dirty.add('a.md');
			await service.runPass();
			await service.flush();

			expect(store.deleted.flat()).toContain('a.md');
			expect(store.rows.has('a.md')).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('writes the pending rows immediately on flush', async () => {
		vi.useFakeTimers();
		try {
			const { service, source, store } = createService();
			if (!store) throw new Error('expected a memory store');
			for (const path of source.edges.keys()) source.dirty.add(path);
			await service.runPass();

			await service.flush();

			expect(store.rows.size).toBe(5);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('VaultIndexService failure recovery', () => {
	it('returns every path of a failed batch to the dirty set', async () => {
		vi.useFakeTimers();
		try {
			const inline = new InlineGraphRunner();
			let failed = false;
			const runner: GraphRunner = {
				applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
					if (!failed) {
						failed = true;
						return Promise.resolve(err({ kind: 'vault', message: 'worker died' }));
					}
					return inline.applyDelta(delta);
				},
				stats: () => inline.stats(),
				applyFacts: (notes) => inline.applyFacts(notes),
				detect: (options) => inline.detect(options),
				analyze: (options) => inline.analyze(options),
				dispose: () => inline.dispose(),
			};
			const { service, source } = createService({ runner });
			for (const path of source.edges.keys()) source.dirty.add(path);

			const first = await service.runPass();
			expect(first.changesSince).toBe(0);
			expect(service.getIndexState().changesSince).toBe(0);

			const second = await service.runPass();
			expect(second.processed).toBe(5);
			expect(second.changesSince).toBe(5);
		} finally {
			vi.useRealTimers();
		}
	});

	it('serves a cached path on the retry after a failed batch without re-extracting', async () => {
		vi.useFakeTimers();
		try {
			const inline = new InlineGraphRunner();
			let failed = false;
			const runner: GraphRunner = {
				applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
					if (!failed) {
						failed = true;
						return Promise.resolve(err({ kind: 'vault', message: 'worker died' }));
					}
					return inline.applyDelta(delta);
				},
				stats: () => inline.stats(),
				applyFacts: (notes) => inline.applyFacts(notes),
				detect: (options) => inline.detect(options),
				analyze: (options) => inline.analyze(options),
				dispose: () => inline.dispose(),
			};
			const { service, source } = createService({ runner });
			for (const path of source.edges.keys()) source.dirty.add(path);

			const first = await service.runPass();
			expect(first.changesSince).toBe(0);
			expect(source.reads.length).toBe(5);

			const second = await service.runPass();
			expect(second.processed).toBe(5);
			expect(second.changesSince).toBe(5);
			// Every retried path came from the cache: no path was extracted twice.
			expect(source.reads.length).toBe(5);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stops an in-flight pass between batches after dispose', async () => {
		vi.useFakeTimers();
		try {
			// 120 notes at the default cap means batches of 50: three batches.
			const paths = Array.from({ length: 120 }, (_, position) => `notes/${position}.md`);
			const inline = new InlineGraphRunner();
			let service: VaultIndexService | undefined;
			const runner: GraphRunner = {
				applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
					// Dispose during the first batch, as an unload mid-pass would.
					service?.dispose();
					return inline.applyDelta(delta);
				},
				stats: () => inline.stats(),
				applyFacts: (notes) => inline.applyFacts(notes),
				detect: (options) => inline.detect(options),
				analyze: (options) => inline.analyze(options),
				dispose: () => inline.dispose(),
			};
			const created = createService({ paths, runner });
			service = created.service;
			for (const path of created.source.edges.keys()) created.source.dirty.add(path);

			const result = await created.service.runPass();

			expect(result.processed).toBe(50);
		} finally {
			vi.useRealTimers();
		}
	});

	it('marks persistence unavailable on a non-quota write failure', async () => {
		vi.useFakeTimers();
		try {
			const store = new MemoryStore();
			store.failPut = new Error('connection closed');
			const { service, source } = createService({ store });
			for (const path of source.edges.keys()) source.dirty.add(path);

			await service.runPass();
			await expect(service.flush()).rejects.toThrow('connection closed');

			expect(service.getIndexState().persistence).toBe('unavailable');
		} finally {
			vi.useRealTimers();
		}
	});

	it('disables persistence on a quota error without stopping the pass', async () => {
		vi.useFakeTimers();
		try {
			const store = new MemoryStore();
			store.failPut = new DOMException('quota', 'QuotaExceededError');
			const { service, source } = createService({ store });
			for (const path of source.edges.keys()) source.dirty.add(path);

			const result = await service.runPass();
			expect(result.processed).toBe(5);
			await service.flush();

			expect(service.getIndexState().persistence).toBe('disabled');
			expect(service.getIndexState().analyzedAt).toBe(42);
		} finally {
			vi.useRealTimers();
		}
	});

	it('swallows a rejected pass triggered by invalidation and runs the next one', async () => {
		vi.useFakeTimers();
		try {
			const inline = new InlineGraphRunner();
			let failed = false;
			const runner: GraphRunner = {
				applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
					if (!failed) {
						failed = true;
						return Promise.reject(new Error('worker crashed'));
					}
					return inline.applyDelta(delta);
				},
				stats: () => inline.stats(),
				applyFacts: (notes) => inline.applyFacts(notes),
				detect: (options) => inline.detect(options),
				analyze: (options) => inline.analyze(options),
				dispose: () => inline.dispose(),
			};
			const { service, source } = createService({ runner });

			service.invalidate('a.md');
			await vi.advanceTimersByTimeAsync(500);

			// The rejected pass reset the running flag instead of wedging the service.
			source.dirty.add('b.md');
			const result = await service.runPass();
			expect(result.processed).toBe(1);
			expect(service.getIndexState().analyzedAt).toBe(42);
		} finally {
			vi.useRealTimers();
		}
	});

	it('marks persistence unavailable when the dispose flush rejects', async () => {
		vi.useFakeTimers();
		try {
			const store = new MemoryStore();
			const { service, source, queue } = createService({ store });
			for (const path of source.edges.keys()) source.dirty.add(path);
			await service.runPass();
			store.failPut = new Error('connection closed');

			expect(() => service.dispose()).not.toThrow();
			await vi.advanceTimersByTimeAsync(0);
			await queue.idle();

			expect(service.getIndexState().persistence).toBe('unavailable');
		} finally {
			vi.useRealTimers();
		}
	});

	it('marks persistence unavailable when the debounced persist rejects', async () => {
		vi.useFakeTimers();
		try {
			const store = new MemoryStore();
			const { service, source, queue } = createService({ store });
			for (const path of source.edges.keys()) source.dirty.add(path);
			await service.runPass();
			store.failPut = new Error('connection closed');

			await vi.advanceTimersByTimeAsync(2000);
			await queue.idle();

			expect(service.getIndexState().persistence).toBe('unavailable');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('VaultIndexService progress cadence', () => {
	it('emits every 100 processed notes plus start and end', async () => {
		const paths = Array.from({ length: 250 }, (_, position) => `notes/${position}.md`);
		const { service, source } = createService({ paths, progressEvery: 100 });
		for (const path of source.edges.keys()) source.dirty.add(path);
		const progress = progressEvents(service);

		await service.runPass();
		await service.flush();

		expect(progress.map((event) => event.processed)).toEqual([0, 100, 200, 250]);
	});
});

describe('VaultIndexService whenIdle', () => {
	/** True once the promise settles: a zero-time timer flush drains every pending microtask. */
	async function settled(promise: Promise<void>): Promise<boolean> {
		let done = false;
		void promise.then(() => {
			done = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		return done;
	}

	/** A runner whose applyDelta waits on one gate per call, so a test controls pass progress. */
	function gatedRunner() {
		const inline = new InlineGraphRunner();
		const gates: Array<() => void> = [];
		const runner: GraphRunner = {
			async applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
				await new Promise<void>((resolve) => gates.push(resolve));
				return inline.applyDelta(delta);
			},
			stats: () => inline.stats(),
			applyFacts: (notes) => inline.applyFacts(notes),
			detect: (options) => inline.detect(options),
			analyze: (options) => inline.analyze(options),
			dispose: () => inline.dispose(),
		};
		return { runner, gates };
	}

	it('does not resolve while a pass is pending and resolves after it finishes', async () => {
		vi.useFakeTimers();
		try {
			const { runner, gates } = gatedRunner();
			const { service, source } = createService({ paths: ['a.md'], runner });
			source.dirty.add('a.md');

			const started = service.start();
			await vi.waitFor(() => expect(gates.length).toBe(1));

			expect(await settled(service.whenIdle())).toBe(false);

			gates[0]?.();
			await started;
			expect(await settled(service.whenIdle())).toBe(true);
			expect(service.getIndexState().analyzedAt).toBe(42);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps waiting for a rerun queued by the finishing pass', async () => {
		vi.useFakeTimers();
		try {
			const { runner, gates } = gatedRunner();
			const { service, source } = createService({ paths: ['a.md'], runner });
			source.dirty.add('a.md');

			const started = service.start();
			await vi.waitFor(() => expect(gates.length).toBe(1));
			service.invalidate('a.md');
			await vi.advanceTimersByTimeAsync(500);
			gates[0]?.();

			// The rerun requested by the first pass starts and is gated again.
			await vi.waitFor(() => expect(gates.length).toBe(2));
			expect(await settled(service.whenIdle())).toBe(false);

			gates[1]?.();
			await started;
			expect(await settled(service.whenIdle())).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('does not resolve during start reconciliation (WR-04)', async () => {
		vi.useFakeTimers();
		try {
			const store = new MemoryStore();
			let releaseLoad: (() => void) | undefined;
			store.loadAll = () =>
				new Promise((resolve) => {
					releaseLoad = () => resolve({ rows: [], dropped: [] });
				});
			const { service } = createService({ store });

			const started = service.start();
			await vi.waitFor(() => expect(releaseLoad).toBeDefined());

			// Reconciliation belongs to the pass sequence: idle must stay false.
			expect(await settled(service.whenIdle())).toBe(false);

			releaseLoad?.();
			await started;
			expect(await settled(service.whenIdle())).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('resolves immediately when no pass is running', async () => {
		const { service } = createService();

		await expect(service.whenIdle()).resolves.toBeUndefined();
	});

	it('stamps lastMetadataEventAt when a vault event invalidates a path', () => {
		vi.useFakeTimers();
		try {
			const { service } = createService();
			expect(service.getIndexState().lastMetadataEventAt).toBeNull();

			service.invalidate('a.md');

			expect(service.getIndexState().lastMetadataEventAt).toBe(42);
		} finally {
			vi.useRealTimers();
		}
	});
});
