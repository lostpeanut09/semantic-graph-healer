/**
 * The whole-vault incremental index pass: drains the metadata source's dirty set,
 * batches extraction through the GraphRunner, persists rows through the SerialQueue
 * and publishes explicit state/progress (ANL-11, INF-03, INF-04).
 */
import type { IndexStore } from '../../infra/indexedDbIndex';
import type { LruCache } from '../../infra/lruCache';
import type { SerialQueue } from '../../infra/serialQueue';
import type { TypedEdge } from '../../model/graph';
import type { IMetadataSource } from '../../ports/metadataSource';
import type { GraphRunner } from '../../ports/graphEngine';
import { initialIndexState, type IndexState } from './indexState';

/** One markdown file as the index sees it: path plus the fingerprint reconciliation compares. */
export interface IndexSnapshotFile {
	path: string;
	mtime: number;
	size: number;
}

/** Every collaborator the service needs; all injectable so tests use the real implementations. */
export interface VaultIndexDeps {
	source: IMetadataSource;
	store: IndexStore | null;
	runner: GraphRunner;
	cache: LruCache<string, TypedEdge[]>;
	queue: SerialQueue;
	files: () => IndexSnapshotFile[];
	thresholds: { workerThreshold: number; maxBatchSize: number; persistIndex: boolean };
	now?: () => number;
	progressEvery?: number;
}

/** What one pass did: notes processed, rows pruned at startup, notes changed since the last pass. */
export interface PassResult {
	processed: number;
	pruned: number;
	changesSince: number;
}

/** Debounce for the batched IndexedDB write, in milliseconds (locked decision). */
export const PERSIST_DEBOUNCE_MS = 2000;

/** Debounce for cache invalidation after a vault event, in milliseconds (locked decision). */
export const INVALIDATE_DEBOUNCE_MS = 500;

/** Progress cadence: start, every N processed notes, end (locked decision). */
export const DEFAULT_PROGRESS_EVERY = 100;

/**
 * Runs whole-vault passes: reconcile persisted state, drain the dirty set, apply batches
 * through the GraphRunner, persist debounced rows, publish state and progress.
 */
export class VaultIndexService extends EventTarget {
	private readonly state: IndexState = initialIndexState();
	private readonly now: () => number;
	private readonly progressEvery: number;

	constructor(private readonly deps: VaultIndexDeps) {
		super();
		this.now = deps.now ?? (() => Date.now());
		this.progressEvery = deps.progressEvery ?? DEFAULT_PROGRESS_EVERY;
	}

	/** The latest published state, copied so callers cannot mutate the service. */
	getIndexState(): IndexState {
		return { ...this.state, progress: { ...this.state.progress } };
	}

	/** Reconciles persisted rows with the current vault, then runs one pass. */
	start(): Promise<PassResult> {
		return this.runPass();
	}

	/** Runs one pass over the drained dirty set. */
	runPass(): Promise<PassResult> {
		return Promise.resolve({ processed: 0, pruned: 0, changesSince: 0 });
	}

	/** Drops a path from the cache and re-queues it, 500 ms debounced. */
	invalidate(_path: string): void {
		// Skeleton: the debounce lands with the invalidation task.
	}

	/** Cancels the pending persist and awaits the queued write. */
	flush(): Promise<void> {
		return Promise.resolve();
	}

	/** Flushes fire-and-forget and clears every timer. */
	dispose(): void {
		// Skeleton: timer cleanup lands with the persistence task.
	}
}
