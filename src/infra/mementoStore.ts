/**
 * Durable, crash-recoverable persistence of the repair memento journal (REP-05).
 *
 * Mirrors the derived-index store (src/infra/indexedDbIndex.ts): one database per
 * vault, validated reads, drop-on-mismatch upgrades and synchronous request firing.
 * The journal is device-local history - it never touches the synced settings file -
 * and it is written AHEAD of every vault mutation: the executor awaits `prepare`
 * before its first write, so a crash is always classifiable on the next start.
 */
import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import { fnv1aHex } from '../model/hash';
import {
	MEMENTO_SCHEMA_VERSION,
	mementoBatchSchema,
	type BatchReport,
	type MementoBatch,
	type MementoFile,
	type MementoPort,
	type MementoState,
} from '../core/repair/repairPlan';
import { DEFAULT_REPAIR_CONSTANTS } from '../core/repair/constants';
import { isQuotaError, OPEN_TIMEOUT_MS, type PersistenceStatus } from './indexedDbIndex';

/** Namespace of every repair database name: one database per vault. */
export const REPAIR_DB_PREFIX = 'sgh-repair::';

/** Shape version of the persisted batch store; a mismatch drops the history. */
export const REPAIR_SCHEMA_VERSION = 1;

/** Meta key holding the shape version actually written by this connection. */
const META_SCHEMA_VERSION = 'schemaVersion';

/** The two stores: a version stamp in `meta`, validated batches in `batches`. */
export interface RepairDb extends DBSchema {
	meta: { key: string; value: unknown };
	batches: {
		key: string;
		value: MementoBatch;
		indexes: { 'by-createdAt': number; 'by-lastAccessedAt': number };
	};
}

/**
 * The per-vault database name: separators normalized and, on Windows, case folded,
 * so two spellings of one vault path cannot open two journals (same identity as
 * `vaultDbName`, under the repair namespace).
 */
export function repairDbName(basePath: string, isWindows: boolean): string {
	const normalized = basePath.replace(/\\/g, '/').replace(/\/+$/, '');
	const identity = isWindows ? normalized.toLowerCase() : normalized;
	return REPAIR_DB_PREFIX + fnv1aHex(identity);
}

/** Why a memento write failed after the store did everything it could. */
export type MementoStoreErrorKind = 'quota' | 'unavailable';

/**
 * Typed memento failure: when a write-ahead journal entry cannot be persisted,
 * the caller must not perform a vault write.
 */
export class MementoStoreError extends Error {
	readonly cause?: unknown;

	constructor(
		readonly kind: MementoStoreErrorKind,
		message: string,
		options?: { cause?: unknown },
	) {
		super(message);
		this.name = 'MementoStoreError';
		this.cause = options?.cause;
	}
}

/** How one journaled file looks now, by exact content comparison. */
export type MementoFileClassification = 'applied' | 'not-applied' | 'conflict';

/** One file's crash classification. */
export interface MementoFileRecovery {
	readonly path: string;
	readonly outcome: MementoFileClassification;
}

/** One prepared batch's crash classification, persisted back to the store. */
export interface MementoRecoverySummary {
	readonly batchId: string;
	readonly state: MementoState;
	readonly files: readonly MementoFileRecovery[];
}

/** Reads the current content of a vault-relative path (the caller owns vault access). */
export type MementoContentReader = (path: string) => Promise<string>;

/** Constructor seams: caps, clock, sizing and log sink are all injected. */
export interface MementoStoreOptions {
	/** Batch count cap; defaults to the repair constant. */
	maxBatches?: number;
	/** Serialized byte cap; defaults to the repair constant. */
	maxBytes?: number;
	/** Clock for true LRU ordering; defaults to wall time. */
	now?: () => number;
	/** Size accounting for the byte cap; defaults to the UTF-8 length of the record. */
	sizeOf?: (batch: MementoBatch) => number;
	log?: (message: string) => void;
}

/** Open seams: the store options plus the database version, opener and timeout. */
export interface OpenRepairOptions extends MementoStoreOptions {
	version?: number;
	open?: typeof openDB;
	timeoutMs?: number;
}

/** One TextEncoder for the default byte accounting. */
const utf8 = new TextEncoder();

/** Default size of one record: its UTF-8 serialization, the same bytes the database stores. */
function defaultMementoSize(batch: MementoBatch): number {
	return utf8.encode(JSON.stringify(batch)).length;
}

/**
 * The MementoPort implementation over one open database.
 *
 * Every read validates against the one canonical schema; a malformed record is
 * deleted and reported, never returned. Eviction is true LRU by `lastAccessedAt`,
 * bounded by both a batch count and a serialized byte cap.
 */
export class MementoStore implements MementoPort {
	private statusValue: PersistenceStatus = 'active';
	private readonly droppedIds: string[] = [];
	private readonly maxBatches: number;
	private readonly maxBytes: number;
	private readonly now: () => number;
	private readonly sizeOf: (batch: MementoBatch) => number;
	private readonly log?: (message: string) => void;

	constructor(
		private readonly db: IDBPDatabase<RepairDb>,
		options: MementoStoreOptions = {},
	) {
		this.maxBatches = options.maxBatches ?? DEFAULT_REPAIR_CONSTANTS.memento.maxBatches;
		this.maxBytes = options.maxBytes ?? DEFAULT_REPAIR_CONSTANTS.memento.maxBytes;
		this.now = options.now ?? Date.now;
		this.sizeOf = options.sizeOf ?? defaultMementoSize;
		this.log = options.log;
	}

	get status(): PersistenceStatus {
		return this.statusValue;
	}

	/** Ids of persisted records dropped because they failed validation, in order. */
	get dropped(): readonly string[] {
		return this.droppedIds;
	}

	/** Abnormal storage close or reset: persistence is unusable for the rest of the session. */
	markUnavailable(): void {
		this.statusValue = 'unavailable';
	}

	/**
	 * Journals one batch as `prepared` and resolves only after the transaction
	 * completed - the caller may write to the vault only after this resolves.
	 */
	async prepare(batch: MementoBatch): Promise<void> {
		const record = mementoBatchSchema.parse({
			...batch,
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			state: 'prepared',
			lastAccessedAt: this.now(),
		});
		try {
			await this.putStrict(record);
		} catch (error) {
			if (!isQuotaError(error)) throw error;
			// Quota: free the least-recently-accessed records, then retry exactly once.
			let evicted = 0;
			try {
				evicted = await this.evictLeastRecentlyUsed();
			} catch (evictionError) {
				this.statusValue = 'disabled';
				throw new MementoStoreError('quota', 'memento storage is full and eviction failed', {
					cause: evictionError,
				});
			}
			if (evicted === 0) {
				this.statusValue = 'disabled';
				throw new MementoStoreError('quota', 'memento storage is full and nothing could be evicted', {
					cause: error,
				});
			}
			try {
				await this.putStrict(record);
			} catch (retryError) {
				this.statusValue = 'disabled';
				throw new MementoStoreError('quota', 'memento storage is full after eviction', {
					cause: retryError,
				});
			}
		}
		await this.evictToCaps();
	}

	async markApplied(batchId: string): Promise<void> {
		await this.transition(batchId, 'applied');
	}

	async markUndone(batchId: string): Promise<void> {
		await this.transition(batchId, 'undone');
	}

	async markRolledBack(batchId: string, report: BatchReport): Promise<void> {
		await this.transition(batchId, 'rolled-back', this.reportMessage(report));
	}

	async markPartial(batchId: string, report: BatchReport): Promise<void> {
		await this.transition(batchId, 'partial', this.reportMessage(report));
	}

	/**
	 * Without a reader: every batch still in `prepared`.
	 * With a reader: classifies each file as applied / not-applied / conflict,
	 * persists the reconciled batch state and returns one summary per batch.
	 */
	scanPrepared(): Promise<readonly MementoBatch[]>;
	scanPrepared(read: MementoContentReader): Promise<readonly MementoRecoverySummary[]>;
	async scanPrepared(
		read?: MementoContentReader,
	): Promise<readonly MementoBatch[] | readonly MementoRecoverySummary[]> {
		const prepared = await this.readPrepared();
		if (!read) return prepared;
		const summaries: MementoRecoverySummary[] = [];
		for (const batch of prepared) {
			const files: MementoFileRecovery[] = [];
			for (const file of batch.files) {
				files.push({ path: file.path, outcome: await this.classifyFile(file, read) });
			}
			const state = recoveredState(files);
			if (state !== batch.state) {
				await this.transition(
					batch.batchId,
					state,
					state === 'partial'
						? 'crash recovery: a file matches neither the before nor the after image'
						: undefined,
				);
			}
			summaries.push({ batchId: batch.batchId, state, files });
		}
		return summaries;
	}

	/** Reads one batch, touches its LRU stamp and drops it if it fails validation. */
	async load(batchId: string): Promise<MementoBatch | null> {
		const transaction = this.db.transaction('batches', 'readwrite');
		const done = transaction.done;
		void done.catch(() => undefined);
		const raw = await transaction.store.get(batchId);
		let result: MementoBatch | null = null;
		if (raw !== undefined) {
			const record = this.parseBatch(raw);
			if (record === null) {
				await transaction.store.delete(batchId);
				this.reportDropped(batchId);
			} else {
				result = { ...record, lastAccessedAt: this.now() };
				await transaction.store.put(result);
			}
		}
		await done;
		return result;
	}

	/** Enforces both caps, evicting least-recently-accessed records first; returns the evicted ids. */
	async evictToCaps(): Promise<readonly string[]> {
		const transaction = this.db.transaction('batches', 'readwrite');
		const done = transaction.done;
		void done.catch(() => undefined);
		const evicted: string[] = [];
		const valid: MementoBatch[] = [];
		let cursor = await transaction.store.openCursor();
		while (cursor) {
			const record = this.parseBatch(cursor.value);
			if (record === null) {
				await cursor.delete();
				this.reportDropped(String(cursor.primaryKey));
			} else {
				valid.push(record);
			}
			cursor = await cursor.continue();
		}
		// Recomputed from the records themselves: at most a few dozen batches, and a
		// running counter in the meta store could drift from the stored records.
		let bytes = valid.reduce((total, record) => total + this.sizeOf(record), 0);
		let count = valid.length;
		if (count > this.maxBatches || bytes > this.maxBytes) {
			let lru = await transaction.store.index('by-lastAccessedAt').openCursor();
			while (lru && (count > this.maxBatches || bytes > this.maxBytes)) {
				const record = this.parseBatch(lru.value);
				await lru.delete();
				if (record !== null) {
					evicted.push(record.batchId);
					count -= 1;
					bytes -= this.sizeOf(record);
				}
				lru = await lru.continue();
			}
		}
		await done;
		return evicted;
	}

	close(): void {
		this.db.close();
	}

	/**
	 * Validates one persisted record: shape, the per-record schema guard, and the
	 * images' self-hashes. Persisted history is untrusted (T-07-04): a record whose
	 * `before`/`after` disagree with their own hashes was tampered with, so it is
	 * dropped here and every consumer (load, recovery, eviction) inherits the check.
	 */
	private parseBatch(value: unknown): MementoBatch | null {
		const parsed = mementoBatchSchema.safeParse(value);
		if (!parsed.success) return null;
		if (parsed.data.schemaVersion !== MEMENTO_SCHEMA_VERSION) return null;
		for (const file of parsed.data.files) {
			if (fnv1aHex(file.before) !== file.beforeHash) return null;
			if (fnv1aHex(file.after) !== file.afterHash) return null;
		}
		return parsed.data;
	}

	private reportDropped(batchId: string): void {
		this.droppedIds.push(batchId);
		this.log?.(`repair memento ${batchId} failed validation and was dropped`);
	}

	/** Opens the write-ahead transaction: strict durability when the runtime accepts it. */
	private beginStrict(): IDBPTransaction<RepairDb, ['batches'], 'readwrite'> {
		try {
			return this.db.transaction('batches', 'readwrite', { durability: 'strict' });
		} catch {
			// A runtime without IDBTransactionOptions still gets the write, just not the flush hint.
			return this.db.transaction('batches', 'readwrite');
		}
	}

	/** One durable put: fire the request synchronously, then await the transaction. */
	private async putStrict(batch: MementoBatch): Promise<void> {
		const transaction = this.beginStrict();
		const written = transaction.store.put(batch);
		const done = transaction.done;
		void done.catch(() => undefined);
		await written;
		await done;
	}

	/** Persists a state transition and touches the LRU stamp in one transaction. */
	private async transition(
		batchId: string,
		next: MementoState,
		lastError?: string,
	): Promise<void> {
		const transaction = this.db.transaction('batches', 'readwrite');
		const done = transaction.done;
		void done.catch(() => undefined);
		const raw = await transaction.store.get(batchId);
		if (raw === undefined) {
			this.log?.(`repair memento ${batchId} is no longer persisted; the transition is session-only`);
		} else {
			const record = this.parseBatch(raw);
			if (record === null) {
				await transaction.store.delete(batchId);
				this.reportDropped(batchId);
			} else {
				const updated: MementoBatch = { ...record, state: next, lastAccessedAt: this.now() };
				if (lastError === undefined) delete updated.lastError;
				else updated.lastError = lastError;
				await transaction.store.put(updated);
			}
		}
		await done;
	}

	/** Deletes the least-recently-accessed records; returns how many were evicted. */
	private async evictLeastRecentlyUsed(count = 1): Promise<number> {
		const transaction = this.db.transaction('batches', 'readwrite');
		const done = transaction.done;
		void done.catch(() => undefined);
		let evicted = 0;
		let cursor = await transaction.store.index('by-lastAccessedAt').openCursor();
		while (cursor && evicted < count) {
			await cursor.delete();
			evicted += 1;
			cursor = await cursor.continue();
		}
		await done;
		return evicted;
	}

	/** Every valid `prepared` batch; invalid rows are deleted and reported. */
	private async readPrepared(): Promise<MementoBatch[]> {
		const prepared: MementoBatch[] = [];
		const transaction = this.db.transaction('batches', 'readwrite');
		const done = transaction.done;
		void done.catch(() => undefined);
		let cursor = await transaction.store.openCursor();
		while (cursor) {
			const record = this.parseBatch(cursor.value);
			if (record === null) {
				await cursor.delete();
				this.reportDropped(String(cursor.primaryKey));
			} else if (record.state === 'prepared') {
				prepared.push(record);
			}
			cursor = await cursor.continue();
		}
		await done;
		return prepared;
	}

	/** Exact content classification against the journaled images, hashes verified first. */
	private async classifyFile(
		file: MementoFile,
		read: MementoContentReader,
	): Promise<MementoFileClassification> {
		// Persisted history is untrusted (T-07-04): a hash that disagrees with its own
		// image means the record was tampered with, so no content decision is trusted.
		if (fnv1aHex(file.before) !== file.beforeHash) return 'conflict';
		if (fnv1aHex(file.after) !== file.afterHash) return 'conflict';
		try {
			const current = await read(file.path);
			if (current === file.after) return 'applied';
			if (current === file.before) return 'not-applied';
			return 'conflict';
		} catch {
			return 'conflict';
		}
	}

	/** One line per problem file for the persisted `lastError`. */
	private reportMessage(report: BatchReport): string | undefined {
		if (report.message) return report.message;
		const problems = report.files.filter(
			(file) => file.outcome === 'conflict' || file.outcome === 'pre-state-mismatch',
		);
		if (problems.length === 0) return undefined;
		return problems.map((file) => `${file.path}: ${file.outcome}`).join('; ');
	}
}

/** The batch state a crash classification proves: applied only when every file equals after. */
function recoveredState(files: readonly MementoFileRecovery[]): MementoState {
	if (files.length === 0) return 'prepared';
	if (files.every((file) => file.outcome === 'applied')) return 'applied';
	if (files.every((file) => file.outcome === 'not-applied')) return 'prepared';
	return 'partial';
}

/**
 * Opens (or creates) one vault's repair database.
 *
 * The journal is device-local history: an incompatible shape is dropped with a
 * visible notice rather than migrated, and an unreadable database yields `null` so
 * the caller keeps its in-memory session history.
 */
export async function openRepairDb(
	name: string,
	options: OpenRepairOptions = {},
): Promise<MementoStore | null> {
	const { version = REPAIR_SCHEMA_VERSION, open = openDB, timeoutMs = OPEN_TIMEOUT_MS } = options;
	let db: IDBPDatabase<RepairDb> | null = null;
	let store: MementoStore | null = null;
	try {
		const opening = open<RepairDb>(name, version, {
			upgrade(database, oldVersion, _newVersion, transaction) {
				if (oldVersion !== 0 && oldVersion !== version) {
					// History, not rebuildable data: dropped with a notice instead of migrated.
					for (const existing of Array.from(database.objectStoreNames)) {
						database.deleteObjectStore(existing);
					}
					options.log?.('repair memento schema changed: the device-local history was dropped');
				}
				if (!database.objectStoreNames.contains('meta')) {
					database.createObjectStore('meta');
				}
				if (!database.objectStoreNames.contains('batches')) {
					const batches = database.createObjectStore('batches', { keyPath: 'batchId' });
					batches.createIndex('by-createdAt', 'createdAt');
					batches.createIndex('by-lastAccessedAt', 'lastAccessedAt');
				}
				void transaction.objectStore('meta').put(version, META_SCHEMA_VERSION);
			},
			blocked() {
				options.log?.('repair memento upgrade blocked by another connection');
			},
			blocking() {
				db?.close();
			},
			terminated() {
				store?.markUnavailable();
			},
		});
		// A blocked upgrade can leave the open pending forever: race a timeout and
		// continue without a durable journal instead of stalling the plugin.
		let timer: number | undefined;
		const timeout = new Promise<null>((resolve) => {
			timer = window.setTimeout(() => resolve(null), timeoutMs);
		});
		try {
			db = await Promise.race([opening, timeout]);
		} finally {
			window.clearTimeout(timer);
		}
		if (db === null) {
			options.log?.('repair memento open timed out: continuing without a durable journal');
			// If the open completes after the timeout, close it: nobody else owns it.
			opening.then((late) => late.close()).catch(() => undefined);
			return null;
		}
		store = new MementoStore(db, options);
		return store;
	} catch {
		return null;
	}
}
