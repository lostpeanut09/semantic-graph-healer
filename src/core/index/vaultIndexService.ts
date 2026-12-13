/**
 * The whole-vault incremental index pass: drains the metadata source's dirty set,
 * batches extraction through the GraphRunner, persists rows through the SerialQueue
 * and publishes explicit state/progress (ANL-11, INF-03, INF-04).
 */
import {
	INDEX_SCHEMA_VERSION,
	isQuotaError,
	type IndexStore,
	type NoteIndexRow,
} from '../../infra/indexedDbIndex';
import type { LruCache } from '../../infra/lruCache';
import type { SerialQueue } from '../../infra/serialQueue';
import type { TypedEdge } from '../../model/graph';
import type { IMetadataSource } from '../../ports/metadataSource';
import type { GraphRunner } from '../../ports/graphEngine';
import {
	INDEX_PROGRESS_EVENT,
	INDEX_STATE_EVENT,
	initialIndexState,
	workerModeFor,
	type IndexState,
} from './indexState';
import { batchSizeFor } from './thresholds';
import { runChunked, TIME_BUDGET_MS, yieldToMain } from './yieldToMain';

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
	private readonly pending = new Set<string>();
	private pendingRows: NoteIndexRow[] = [];
	/** Paths deleted from the graph, persisted in the same debounced write as the upserts. */
	private pendingDeletes: string[] = [];
	private persistTimer: number | null = null;
	private invalidateTimer: number | null = null;
	private readonly invalidated = new Set<string>();
	/** Paths invalidated since detection last drained them: their facts re-read (WR-01). */
	private readonly changedPaths = new Set<string>();
	private readonly now: () => number;
	private readonly progressEvery: number;
	/** Terminal after {@link dispose}: an in-flight pass stops between batches, timers never rearm. */
	private disposed = false;
	/** Tail of the serialized work chain: passes and exclusive sections run one at a time. */
	private workTail: Promise<void> = Promise.resolve();
	/** Work items queued or running on the chain: invalidation queues one rerun, never more. */
	private queued = 0;
	/** A pass was requested while the chain was busy: run once more when it drains. */
	private rerunRequested = false;

	constructor(private readonly deps: VaultIndexDeps) {
		super();
		this.now = deps.now ?? (() => Date.now());
		this.progressEvery = deps.progressEvery ?? DEFAULT_PROGRESS_EVERY;
	}

	/** The latest published state, copied so callers cannot mutate the service. */
	getIndexState(): IndexState {
		return { ...this.state, progress: { ...this.state.progress } };
	}

	/**
	 * Reconciles persisted rows with the current vault, then runs one pass.
	 *
	 * Queued on the same chain as the passes: a vault event's debounced pass can
	 * never overlap the reconciliation, and whenIdle covers the whole sequence (WR-04).
	 */
	start(): Promise<PassResult> {
		return this.enqueueWork(() => this.reconcileAndRun());
	}

	private async reconcileAndRun(): Promise<PassResult> {
		const files = this.deps.files();
		this.state.workerMode = workerModeFor(files.length, this.deps.thresholds.workerThreshold);
		this.state.persistence = this.deps.store ? this.deps.store.status : 'disabled';
		this.publish();

		let pruned = 0;
		const store = this.deps.store;
		if (!store) {
			// No store: the session works in memory, visibly.
			this.state.prunedCount = 0;
			await this.seedPending(files);
		} else {
			const [{ rows, dropped }, meta] = await Promise.all([store.loadAll(), store.readMeta()]);
			if (meta === null || meta.schemaVersion !== INDEX_SCHEMA_VERSION) {
				// T-04-17: no trusted meta means no trusted rows - drop and rebuild.
				await store.clear();
				this.state.prunedCount = 0;
				await this.seedPending(files);
			} else {
				const stored = new Map<string, NoteIndexRow>();
				await runChunked(rows, (row) => {
					stored.set(row.path, row);
				});
				const current = new Map<string, IndexSnapshotFile>();
				await runChunked(files, (file) => {
					current.set(file.path, file);
				});
				const missing = [...stored.keys()].filter((path) => !current.has(path));
				// One deleteBatch: its own transaction, never held across another await.
				if (missing.length > 0) await store.deleteBatch(missing);
				pruned = missing.length;
				this.state.prunedCount = pruned;
				for (const path of dropped) this.pending.add(path);
				// Rows that still match are the persisted graph: replay them into the runner
				// so stats/adjacency describe the whole vault after a reload, not just the delta.
				const replay: NoteIndexRow[] = [];
				await runChunked([...current], ([path, file]) => {
					const row = stored.get(path);
					if (!row || row.mtime !== file.mtime || row.size !== file.size) {
						this.pending.add(path);
					} else {
						replay.push(row);
					}
				});
				await this.replayRows(replay);
				this.state.analyzedAt = meta.analyzedAt;
			}
			this.state.persistence = store.status;
		}

		const result = await this.runPassOnce();
		return { ...result, pruned };
	}

	/** Seeds the dirty set from every vault file in cooperative slices (INF-11). */
	private async seedPending(files: readonly IndexSnapshotFile[]): Promise<void> {
		await runChunked(files, (file) => {
			this.pending.add(file.path);
		});
	}

	/**
	 * Feeds matching persisted rows into the runner in batches. A failed batch is
	 * re-queued for re-extraction, so a bad replay degrades to a full re-read.
	 */
	private async replayRows(rows: readonly NoteIndexRow[]): Promise<void> {
		const batchSize = batchSizeFor(rows.length, this.deps.thresholds.maxBatchSize);
		for (let start = 0; start < rows.length; start += batchSize) {
			if (this.disposed) return;
			const slice = rows.slice(start, start + batchSize);
			const applied = await this.deps.runner.applyDelta({
				upserts: slice.map(({ path, edges }) => ({ path, edges })),
				deletes: [],
			});
			if (!applied.ok) {
				for (const row of slice) this.pending.add(row.path);
			}
		}
	}

	/**
	 * Runs one pass over the drained dirty set; a pass requested meanwhile runs
	 * right after. Passes are serialized, so two callers can never overlap.
	 */
	runPass(): Promise<PassResult> {
		return this.enqueueWork(() => this.runPassOnce());
	}

	/**
	 * Runs `work` with index passes paused: it queues on the pass chain, so a
	 * detection never reads a half-applied delta and a pass never runs during it
	 * (WR-05).
	 */
	runExclusive<T>(work: () => Promise<T>): Promise<T> {
		return this.enqueueWork(work);
	}

	/**
	 * Resolves once the chain has no running or queued work - detection calls
	 * this before running so a report never describes a half-indexed graph
	 * (05-RESEARCH Pitfall 11). It never starts a pass and never rejects: a
	 * failed pass still lets the caller proceed, and a rerun queued by the
	 * finishing work is waited for too.
	 */
	async whenIdle(): Promise<void> {
		for (;;) {
			const tail = this.workTail;
			await tail;
			if (tail === this.workTail) return;
		}
	}

	/**
	 * Queues `work` behind every pass or exclusive section already on the chain
	 * and resolves with its result. The chain itself never rejects: a failed
	 * item still releases the next one (WR-04).
	 */
	private enqueueWork<T>(work: () => Promise<T>): Promise<T> {
		const previous = this.workTail;
		let release!: () => void;
		this.workTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.queued += 1;
		return previous.then(async () => {
			try {
				return await work();
			} finally {
				this.queued -= 1;
				release();
				if (this.rerunRequested) {
					this.rerunRequested = false;
					this.requestPass();
				}
			}
		});
	}

	private async runPassOnce(): Promise<PassResult> {
		const paths = new Set(this.pending);
		this.pending.clear();
		// The source's dirty set stays authoritative: a drained path is never served
		// from the cache, even when an entry survives from an earlier pass.
		const dirty = new Set<string>();
		for (const path of this.deps.source.drainDirtyPaths()) {
			dirty.add(path);
			paths.add(path);
		}
		const total = paths.size;
		this.emitProgress(0, total);

		const list = [...paths];
		const batchSize = batchSizeFor(total, this.deps.thresholds.maxBatchSize);
		const files = new Map<string, IndexSnapshotFile>();
		await runChunked(this.deps.files(), (file) => {
			files.set(file.path, file);
		});
		let processed = 0;
		let changesSince = 0;
		let lastEmitted = 0;
		// INF-11: one 500-note batch can finish inside runChunked's budget, so the outer
		// loop must yield too - otherwise a 100k pass blocks the main thread for its whole
		// duration (measured ~550 ms) even though every batch was individually small.
		let sliceStart = performance.now();

		for (let start = 0; start < list.length; start += batchSize) {
			// Disposed mid-pass (plugin unload): stop before touching the runner again.
			if (this.disposed) break;
			// Yield between batches when this slice already ran past the budget, so a
			// long pass never blocks the main thread across its whole duration (INF-11).
			if (performance.now() - sliceStart >= TIME_BUDGET_MS) {
				await yieldToMain();
				sliceStart = performance.now();
			}
			const slice = list.slice(start, start + batchSize);
			const upserts: Array<{ path: string; edges: TypedEdge[] }> = [];
			const deletes: string[] = [];
			await runChunked(slice, (path) => {
				// A hit skips the MetadataCache round-trip entirely; get() refreshes recency.
				const cached = dirty.has(path) ? undefined : this.deps.cache.get(path);
				if (cached !== undefined) {
					upserts.push({ path, edges: cached });
				} else {
					const result = this.deps.source.edgesForPath(path);
					if (result.ok) {
						this.deps.cache.set(path, result.value);
						upserts.push({ path, edges: result.value });
					} else if (result.error.kind === 'not_found') {
						// A deleted note must never be re-served from the cache.
						this.deps.cache.delete(path);
						deletes.push(path);
					} else {
						// A read failure is retried by the next pass, never dropped - and never
						// with the pre-change extraction, so the entry is evicted first.
						this.deps.cache.delete(path);
						this.pending.add(path);
					}
				}
				processed += 1;
				if (processed - lastEmitted >= this.progressEvery) {
					lastEmitted = processed;
					this.emitProgress(processed, total);
				}
			});

			const applied = await this.deps.runner.applyDelta({ upserts, deletes });
			if (!applied.ok) {
				for (const path of slice) this.pending.add(path);
				continue;
			}
			// T-04-20: only paths whose batch applied count as changed.
			changesSince += upserts.length + deletes.length;
			const stamp = this.now();
			this.schedulePersist(
				upserts.flatMap(({ path, edges }) => {
					const file = files.get(path);
					return file ? [{ path, mtime: file.mtime, size: file.size, updatedAt: stamp, edges }] : [];
				}),
				deletes,
			);
		}

		this.state.analyzedAt = this.now();
		this.state.changesSince = changesSince;
		this.emitProgress(processed, total);
		this.publish();
		return { processed, pruned: 0, changesSince };
	}

	/** Drops a path from the cache and re-queues it, 500 ms debounced. */
	invalidate(path: string): void {
		if (this.disposed) return;
		// Freshness axis: a vault/metadata event was observed now (DET-16).
		this.state.lastMetadataEventAt = this.now();
		this.invalidated.add(path);
		this.changedPaths.add(path);
		if (this.invalidateTimer !== null) window.clearTimeout(this.invalidateTimer);
		this.invalidateTimer = window.setTimeout(() => {
			this.invalidateTimer = null;
			for (const invalidated of this.invalidated) {
				this.deps.cache.delete(invalidated);
				this.pending.add(invalidated);
			}
			this.invalidated.clear();
			// Without this trigger the re-queued paths would never be drained: the only
			// other caller of runPass is start().
			this.requestPass();
		}, INVALIDATE_DEBOUNCE_MS);
	}

	/**
	 * Hands detection the paths invalidated since the last drain, clearing them:
	 * their facts are re-read so an edit, rename or create reaches the detectors
	 * without re-cloning the vault (WR-01).
	 */
	drainChangedPaths(): string[] {
		const paths = [...this.changedPaths];
		this.changedPaths.clear();
		return paths;
	}

	/** Starts a pass unless the chain is busy, in which case exactly one more runs after it. */
	private requestPass(): void {
		if (this.disposed) return;
		if (this.queued > 0) {
			this.rerunRequested = true;
			return;
		}
		void this.runPass().catch(() => undefined);
	}

	/** Cancels the pending persist and awaits the queued write. */
	flush(): Promise<void> {
		if (this.persistTimer !== null) {
			window.clearTimeout(this.persistTimer);
			this.persistTimer = null;
		}
		return this.writePending();
	}

	/** Flushes fire-and-forget and clears every timer; terminal for the service. */
	dispose(): void {
		this.disposed = true;
		if (this.invalidateTimer !== null) {
			window.clearTimeout(this.invalidateTimer);
			this.invalidateTimer = null;
		}
		if (this.persistTimer !== null) {
			window.clearTimeout(this.persistTimer);
			this.persistTimer = null;
		}
		void this.flush().catch(() => undefined);
	}

	private schedulePersist(rows: NoteIndexRow[], deletes: string[] = []): void {
		if (this.disposed) return;
		if ((rows.length === 0 && deletes.length === 0) || !this.deps.thresholds.persistIndex || !this.deps.store) {
			return;
		}
		this.pendingRows.push(...rows);
		this.pendingDeletes.push(...deletes);
		if (this.persistTimer !== null) window.clearTimeout(this.persistTimer);
		this.persistTimer = window.setTimeout(() => {
			this.persistTimer = null;
			void this.writePending().catch(() => undefined);
		}, PERSIST_DEBOUNCE_MS);
	}

	private writePending(): Promise<void> {
		const rows = this.pendingRows.splice(0);
		const deletes = this.pendingDeletes.splice(0);
		const store = this.deps.store;
		if ((rows.length === 0 && deletes.length === 0) || !store) return Promise.resolve();
		const analyzedAt = this.state.analyzedAt;
		return this.deps.queue.run(async () => {
			try {
				// Deletes first: a path that moved is deleted before its new row lands.
				if (deletes.length > 0) await store.deleteBatch(deletes);
				if (rows.length > 0) {
					await store.putBatch(rows);
					if (analyzedAt !== null) {
						await store.writeMeta({ schemaVersion: INDEX_SCHEMA_VERSION, analyzedAt });
					}
				}
			} catch (error) {
				// Every failure stays visible: quota disables persistence, anything else
				// (closed connection, constraint error) marks it unavailable.
				this.state.persistence = isQuotaError(error) ? 'disabled' : 'unavailable';
				this.publish();
				if (!isQuotaError(error)) throw error;
			}
		});
	}

	private publish(): void {
		this.dispatchEvent(new CustomEvent(INDEX_STATE_EVENT, { detail: this.getIndexState() }));
	}

	private emitProgress(processed: number, total: number): void {
		this.state.progress = { processed, total };
		this.dispatchEvent(new CustomEvent(INDEX_PROGRESS_EVENT, { detail: { processed, total } }));
	}
}
