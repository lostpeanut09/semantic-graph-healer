/**
 * Device-local persistence of the derived note index in IndexedDB (INF-04).
 *
 * The index never touches vault files or `data.json` (04-RESEARCH.md Pitfall 13): it is derived
 * data, stored per vault, validated on every read and dropped wholesale when its schema changes.
 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import * as z from 'zod/mini';
import { typedEdgeSchema } from '../model/schemas';

/** Namespace of every index database name: one database per vault. */
export const INDEX_DB_PREFIX = 'sgh-index::';

/** Shape version of the persisted row/meta contract; a mismatch drops the stores and rebuilds. */
export const INDEX_SCHEMA_VERSION = 1;

/** Persistence health for the session: active until storage fails, then visibly degraded. */
export type PersistenceStatus = 'active' | 'disabled' | 'unavailable';

/** One persisted note: its fingerprint, derived edges and the time they were derived. */
export const noteIndexRowSchema = z.object({
	path: z.string(),
	mtime: z.number(),
	size: z.number(),
	updatedAt: z.number(),
	edges: z.array(typedEdgeSchema),
});
/** A validated persisted note row. */
export type NoteIndexRow = z.infer<typeof noteIndexRowSchema>;

/** The meta-record shape: a schema version plus the last analysis stamp. */
export const indexMetaSchema = z.object({
	schemaVersion: z.number(),
	analyzedAt: z.nullable(z.number()),
});
/** A validated meta record. */
export type IndexMeta = z.infer<typeof indexMetaSchema>;

/** The two stores: version stamps in `meta`, validated rows in `notes`. */
export interface HealerDb extends DBSchema {
	meta: { key: string; value: unknown };
	notes: {
		key: string;
		value: NoteIndexRow;
		indexes: { 'by-updatedAt': number };
	};
}

/**
 * 32-bit FNV-1a over each UTF-16 code unit, as 8 lowercase hex characters.
 * A non-cryptographic hash is enough: the database name only separates vaults on one origin.
 */
export function fnv1aHex(input: string): string {
	let hash = 0x811c9dc5;
	for (let position = 0; position < input.length; position += 1) {
		hash ^= input.charCodeAt(position);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * The per-vault database name (T-04-08): separators normalized and, on Windows, case folded, so
 * two spellings of one vault path cannot open two databases (or read each other's index).
 */
export function vaultDbName(basePath: string, isWindows: boolean): string {
	const normalized = basePath.replace(/\\/g, '/').replace(/\/+$/, '');
	const identity = isWindows ? normalized.toLowerCase() : normalized;
	return INDEX_DB_PREFIX + fnv1aHex(identity);
}

/** Classifies the storage-full error specifically, never a broad catch (T-04-09). */
export function isQuotaError(error: unknown): boolean {
	return error instanceof DOMException && error.name === 'QuotaExceededError';
}

/** The port the index service (plan 04-09) depends on. */
export interface IndexStore {
	readonly status: PersistenceStatus;
	loadAll(): Promise<{ rows: NoteIndexRow[]; dropped: string[] }>;
	putBatch(rows: readonly NoteIndexRow[]): Promise<void>;
	deleteBatch(paths: readonly string[]): Promise<void>;
	readMeta(): Promise<IndexMeta | null>;
	writeMeta(meta: IndexMeta): Promise<void>;
	clear(): Promise<void>;
	close(): void;
}

/**
 * The IndexStore implementation over one open database.
 *
 * Every read validates; a storage failure degrades {@link status} visibly instead of throwing
 * from unrelated calls.
 */
export class IndexedDbIndex implements IndexStore {
	private statusValue: PersistenceStatus = 'active';

	constructor(
		private readonly db: IDBPDatabase<HealerDb>,
		private readonly log?: (message: string) => void,
	) {}

	get status(): PersistenceStatus {
		return this.statusValue;
	}

	/** Abnormal storage close: persistence is unusable for the rest of the session. */
	markUnavailable(): void {
		this.statusValue = 'unavailable';
	}

	async loadAll(): Promise<{ rows: NoteIndexRow[]; dropped: string[] }> {
		const rows: NoteIndexRow[] = [];
		const dropped: string[] = [];
		const transaction = this.db.transaction('notes', 'readwrite');
		// Observe `done` from the start: when a cursor request rejects first, `done`
		// rejects with the abort reason too - an unhandled rejection without this.
		const done = transaction.done;
		void done.catch(() => undefined);
		let cursor = await transaction.store.openCursor();
		while (cursor) {
			const parsed = noteIndexRowSchema.safeParse(cursor.value);
			if (parsed.success) {
				rows.push(parsed.data);
			} else {
				// Persisted rows are untrusted (T-04-07): report the path for rebuild and delete
				// the row - it is never spread into the graph.
				const path = (cursor.value as { path?: unknown }).path;
				dropped.push(typeof path === 'string' ? path : String(path));
				await cursor.delete();
			}
			cursor = await cursor.continue();
		}
		await done;
		return { rows, dropped };
	}

	async putBatch(rows: readonly NoteIndexRow[]): Promise<void> {
		if (rows.length === 0) return;
		try {
			const transaction = this.db.transaction('notes', 'readwrite');
			// Fire every request synchronously inside the transaction, then await the batch:
			// awaiting a non-IDB promise mid-transaction would let it auto-commit (Pitfall 4).
			const writes = rows.map((row) => transaction.store.put(row));
			// `done` rejects with the abort reason when a write rejects first; keep it
			// observed so that rejection is never unhandled, while still awaiting it.
			const done = transaction.done;
			void done.catch(() => undefined);
			await Promise.all(writes);
			await done;
		} catch (error) {
			// Quota exhaustion must stay visible (T-04-09): disable persistence, then rethrow.
			if (isQuotaError(error)) {
				this.statusValue = 'disabled';
				this.log?.('IndexedDB quota exhausted: persistence disabled for this session');
			}
			throw error;
		}
	}

	async deleteBatch(paths: readonly string[]): Promise<void> {
		if (paths.length === 0) return;
		const transaction = this.db.transaction('notes', 'readwrite');
		const deletes = paths.map((path) => transaction.store.delete(path));
		const done = transaction.done;
		void done.catch(() => undefined);
		await Promise.all(deletes);
		await done;
	}

	async readMeta(): Promise<IndexMeta | null> {
		const [schemaVersion, analyzedAt] = await Promise.all([
			this.db.get('meta', 'schemaVersion'),
			this.db.get('meta', 'analyzedAt'),
		]);
		const parsed = indexMetaSchema.safeParse({
			schemaVersion,
			analyzedAt: typeof analyzedAt === 'number' ? analyzedAt : null,
		});
		return parsed.success ? parsed.data : null;
	}

	async writeMeta(meta: IndexMeta): Promise<void> {
		const parsed = indexMetaSchema.parse(meta);
		const transaction = this.db.transaction('meta', 'readwrite');
		const writes = [
			transaction.store.put(parsed.schemaVersion, 'schemaVersion'),
			transaction.store.put(parsed.analyzedAt, 'analyzedAt'),
		];
		const done = transaction.done;
		void done.catch(() => undefined);
		await Promise.all(writes);
		await done;
	}

	async clear(): Promise<void> {
		const transaction = this.db.transaction(['meta', 'notes'], 'readwrite');
		const clears = [
			transaction.objectStore('meta').clear(),
			transaction.objectStore('notes').clear(),
		];
		const done = transaction.done;
		void done.catch(() => undefined);
		await Promise.all(clears);
		await done;
	}

	close(): void {
		this.db.close();
	}
}

/** Injection seams for {@link openIndexDb}: a version override, the openDB implementation, a log sink. */
export interface OpenIndexOptions {
	version?: number;
	open?: typeof openDB;
	log?: (message: string) => void;
	/** How long to wait for the database to open before continuing without persistence. */
	timeoutMs?: number;
}

/** Default wait for IndexedDB to open: a blocked upgrade must not stall the whole index setup. */
export const OPEN_TIMEOUT_MS = 5000;

/**
 * Opens (or creates) one vault's index database.
 *
 * The persisted index is derived data, so an incompatible shape is dropped rather than
 * migrated; an unreadable database yields `null` and the caller keeps working in memory.
 */
export async function openIndexDb(
	name: string,
	options: OpenIndexOptions = {},
): Promise<IndexedDbIndex | null> {
	const { version = INDEX_SCHEMA_VERSION, open = openDB, log, timeoutMs = OPEN_TIMEOUT_MS } = options;
	let db: IDBPDatabase<HealerDb> | null = null;
	let index: IndexedDbIndex | null = null;
	try {
		const opening = open<HealerDb>(name, version, {
			upgrade(database, oldVersion, _newVersion, transaction) {
				// The persisted index is derived: an incompatible shape is dropped, never migrated.
				if (oldVersion !== 0 && oldVersion !== version) {
					for (const store of Array.from(database.objectStoreNames)) {
						database.deleteObjectStore(store);
					}
				}
				if (!database.objectStoreNames.contains('meta')) {
					database.createObjectStore('meta');
				}
				if (!database.objectStoreNames.contains('notes')) {
					database
						.createObjectStore('notes', { keyPath: 'path' })
						.createIndex('by-updatedAt', 'updatedAt');
				}
				void transaction.objectStore('meta').put(version, 'schemaVersion');
				void transaction.objectStore('meta').put(null, 'analyzedAt');
			},
			blocked() {
				log?.('IndexedDB upgrade blocked by another connection');
			},
			blocking() {
				db?.close();
			},
			terminated() {
				index?.markUnavailable();
			},
		});
		// A blocked upgrade can leave the open pending forever (another window holds the
		// old connection): race a timeout and degrade to memory instead of stalling setup.
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), timeoutMs);
		});
		try {
			db = await Promise.race([opening, timeout]);
		} finally {
			clearTimeout(timer);
		}
		if (db === null) {
			log?.('IndexedDB open timed out: continuing without persistence');
			// If the open completes after the timeout, close it: nobody else owns it.
			opening.then((late) => late.close()).catch(() => undefined);
			return null;
		}
		index = new IndexedDbIndex(db, log);
		return index;
	} catch {
		return null;
	}
}
