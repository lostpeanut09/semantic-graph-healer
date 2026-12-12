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
import { err, ok } from '../../../src/model/errors';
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
	now?: () => number;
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
		now: options.now ?? (() => 42),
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
