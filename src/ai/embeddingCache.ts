/**
 * Device-local embedding cache: its own per-vault IndexedDB database
 * (`sgh-embeddings::` + fnv1a identity), cloning the shipped index store's
 * discipline — Zod-validated rows with corrupt-row drop+report, quota
 * disables persistence instead of throwing into callers, and a blocked open
 * races a 5 s timeout into memory-only operation. Rows are keyed
 * `modelId:contentHash`; bounds are 50000 entries / ~200 MB with
 * oldest-updatedAt-first eviction.
 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import * as z from 'zod/mini';
import { contentDigestHex, fnv1aHex, vaultIdentity } from '../model/hash';
import { raceOpenTimeout } from '../infra/openTimeout';
import type { Result } from '../model/errors';
import {
	DISABLED_REASON,
	errAi,
	okAi,
	raceWithTimeout,
	type AiError,
	type AiProviderPort,
} from './port';

/** Per-vault embeddings database name prefix (identity hash appended). */
export const EMBEDDINGS_DB_PREFIX = 'sgh-embeddings::';
/** IndexedDB schema version of the embeddings store. */
export const EMBEDDING_SCHEMA_VERSION = 1;
/** Hard entry cap for the embedding cache (oldest-updatedAt evicted first). */
export const EMBEDDING_CACHE_MAX_ENTRIES = 50000;
/** Soft byte cap for the embedding cache (~200 MB of rows). */
export const EMBEDDING_CACHE_MAX_BYTES = 200 * 1024 * 1024;
/** Blocked-open race budget (ms) before degrading to memory-only. */
export const EMBEDDING_OPEN_TIMEOUT_MS = 5000;

/** Cache persistence status: IndexedDB-backed, memory-only fallback, or disabled after a storage failure. */
export type EmbeddingCacheStatus = 'active' | 'disabled' | 'memory';

/** One persisted embedding row: plain number[] so the boundary schema stays Zod-friendly. */
export const embeddingRowSchema = z.object({
	key: z.string(),
	modelId: z.string(),
	contentHash: z.string(),
	dims: z.number(),
	vector: z.array(z.number()),
	updatedAt: z.number(),
});
/** One persisted embedding row (inferred from {@link embeddingRowSchema}). */
export type EmbeddingRow = z.infer<typeof embeddingRowSchema>;

interface EmbeddingDb extends DBSchema {
	embeddings: {
		key: string;
		value: EmbeddingRow;
		indexes: { 'by-updatedAt': number };
	};
}

/** The per-vault embeddings database name (same identity folding as the index store). */
export function embeddingDbName(basePath: string, isWindows: boolean): string {
	return EMBEDDINGS_DB_PREFIX + fnv1aHex(vaultIdentity(basePath, isWindows));
}

/**
 * The exact cache key for one text under one model. The digest is the
 * 128-bit {@link contentDigestHex}: a 32-bit key over up to 50,000 rows
 * collides with probability ~25% at cap, silently returning another
 * text's vector - rows from the 32-bit era simply miss and re-embed.
 */
export function embeddingKey(modelId: string, text: string): string {
	return `${modelId}:${contentDigestHex(text)}`;
}

function rowBytes(row: EmbeddingRow): number {
	return row.key.length + row.modelId.length + row.vector.length * 8 + 64;
}

/**
 * Whether a vector may enter or leave the cache: non-empty, every entry
 * finite, and non-zero norm. An empty or zero-norm row is a poisoned entry
 * (it would score cosine 0 as a manufactured REJECTED), never a usable hit.
 */
function isUsableVector(vector: ArrayLike<number>): boolean {
	if (vector.length === 0) return false;
	let norm = 0;
	for (let index = 0; index < vector.length; index += 1) {
		const entry = vector[index] as number;
		if (!Number.isFinite(entry)) return false;
		norm += entry * entry;
	}
	return norm > 0;
}

/** Raw row storage the cache validates over; IndexedDB and memory both fit. */
export interface EmbeddingRowStore {
	get(key: string): Promise<unknown>;
	put(row: EmbeddingRow): Promise<void>;
	delete(key: string): Promise<void>;
	count(): Promise<number>;
	totalBytes(): Promise<number>;
	/** Keys oldest-updatedAt first, at most `limit` of them. */
	oldestKeys(limit: number): Promise<string[]>;
	close(): void;
}

/** In-memory row store: the blocked-open fallback and the unit-test double. */
export class MemoryEmbeddingStore implements EmbeddingRowStore {
	private readonly rows = new Map<string, EmbeddingRow>();

	async get(key: string): Promise<unknown> {
		return this.rows.get(key);
	}

	async put(row: EmbeddingRow): Promise<void> {
		this.rows.set(row.key, row);
	}

	async delete(key: string): Promise<void> {
		this.rows.delete(key);
	}

	async count(): Promise<number> {
		return this.rows.size;
	}

	async totalBytes(): Promise<number> {
		let total = 0;
		for (const row of this.rows.values()) total += rowBytes(row);
		return total;
	}

	async oldestKeys(limit: number): Promise<string[]> {
		return [...this.rows.values()]
			.sort((a, b) => a.updatedAt - b.updatedAt || (a.key < b.key ? -1 : 1))
			.slice(0, limit)
			.map((row) => row.key);
	}

	close(): void {
		// Nothing to release in memory.
	}
}

class IndexedDbEmbeddingStore implements EmbeddingRowStore {
	constructor(private readonly db: IDBPDatabase<EmbeddingDb>) {}

	async get(key: string): Promise<unknown> {
		return this.db.get('embeddings', key);
	}

	async put(row: EmbeddingRow): Promise<void> {
		await this.db.put('embeddings', row);
	}

	async delete(key: string): Promise<void> {
		await this.db.delete('embeddings', key);
	}

	async count(): Promise<number> {
		return this.db.count('embeddings');
	}

	async totalBytes(): Promise<number> {
		let total = 0;
		let cursor = await this.db.transaction('embeddings').store.openCursor();
		while (cursor) {
			const parsed = embeddingRowSchema.safeParse(cursor.value);
			if (parsed.success) total += rowBytes(parsed.data);
			cursor = await cursor.continue();
		}
		return total;
	}

	async oldestKeys(limit: number): Promise<string[]> {
		const keys: string[] = [];
		let cursor = await this.db.transaction('embeddings').store.index('by-updatedAt').openCursor();
		while (cursor && keys.length < limit) {
			keys.push(cursor.primaryKey);
			cursor = await cursor.continue();
		}
		return keys;
	}

	close(): void {
		this.db.close();
	}
}

/** Options for {@link EmbeddingCache} construction. */
export interface EmbeddingCacheOptions {
	log?: (message: string) => void;
	now?: () => number;
	maxEntries?: number;
	maxBytes?: number;
	status?: EmbeddingCacheStatus;
	/**
	 * Fires exactly once when a storage failure transitions the cache to
	 * `disabled` (quota degradation made user-visible by the host, mirroring
	 * the worker-mode one-time Notice). A throwing callback never breaks put.
	 */
	onDisabled?: () => void;
}

/**
 * Cache facade over a row store. Every storage failure degrades visibly:
 * quota disables the cache (reads miss, writes no-op) and no method throws
 * into an unrelated caller.
 */
export class EmbeddingCache {
	private statusValue: EmbeddingCacheStatus;
	private readonly log?: (message: string) => void;
	private readonly onDisabled?: () => void;
	private readonly now: () => number;
	private readonly maxEntries: number;
	private readonly maxBytes: number;

	constructor(
		private readonly store: EmbeddingRowStore,
		options: EmbeddingCacheOptions = {},
	) {
		this.statusValue = options.status ?? 'active';
		this.log = options.log;
		this.onDisabled = options.onDisabled;
		this.now = options.now ?? Date.now;
		this.maxEntries = options.maxEntries ?? EMBEDDING_CACHE_MAX_ENTRIES;
		this.maxBytes = options.maxBytes ?? EMBEDDING_CACHE_MAX_BYTES;
	}

	get status(): EmbeddingCacheStatus {
		return this.statusValue;
	}

	/** A memory-only cache (blocked-open fallback, tests). */
	static memory(options: EmbeddingCacheOptions = {}): EmbeddingCache {
		return new EmbeddingCache(new MemoryEmbeddingStore(), { status: 'memory', ...options });
	}

	/**
	 * Reads one vector. A row whose dims disagree with `expectedDims` (the
	 * dimension-poisoning guard) is dropped and reads as a miss; so is any
	 * corrupt row.
	 */
	async get(modelId: string, text: string, expectedDims?: number): Promise<Float32Array | null> {
		if (this.statusValue === 'disabled') return null;
		const key = embeddingKey(modelId, text);
		let raw: unknown;
		try {
			raw = await this.store.get(key);
		} catch {
			return null;
		}
		if (raw === undefined || raw === null) return null;
		const parsed = embeddingRowSchema.safeParse(raw);
		const corrupt =
			!parsed.success ||
			parsed.data.key !== key ||
			parsed.data.vector.length !== parsed.data.dims ||
			!isUsableVector(parsed.data.vector);
		const dimsMismatch =
			parsed.success && expectedDims !== undefined && parsed.data.dims !== expectedDims;
		if (corrupt || dimsMismatch) {
			if (corrupt) this.log?.('cache: dropping corrupt row');
			await this.store.delete(key).catch(() => undefined);
			return null;
		}
		return Float32Array.from(parsed.data.vector);
	}

	/** Stores one vector, then evicts oldest-first until both caps hold. Never throws. */
	async put(modelId: string, text: string, vector: Float32Array): Promise<void> {
		if (this.statusValue === 'disabled') return;
		if (!isUsableVector(vector)) return;
		const row: EmbeddingRow = {
			key: embeddingKey(modelId, text),
			modelId,
			contentHash: contentDigestHex(text),
			dims: vector.length,
			vector: [...vector],
			updatedAt: this.now(),
		};
		try {
			await this.store.put(row);
		} catch {
			// Only reachable on the transition (later puts return early above).
			this.statusValue = 'disabled';
			this.log?.('embedding cache disabled (storage failure)');
			try {
				this.onDisabled?.();
			} catch {
				// A host Notice callback must never break the caller.
			}
			return;
		}
		try {
			for (;;) {
				const count = await this.store.count();
				const bytes = count > this.maxEntries ? Number.POSITIVE_INFINITY : await this.store.totalBytes();
				if (count <= this.maxEntries && bytes <= this.maxBytes) break;
				const oldest = await this.store.oldestKeys(1);
				if (oldest.length === 0) break;
				await this.store.delete(oldest[0] as string);
			}
		} catch {
			// Eviction trouble must not break the caller either.
			this.log?.('cache: eviction failed');
		}
	}

	/**
	 * Embeds `texts` through `port`, serving cache hits without a transport
	 * call and sending one batch for the misses. Cached vectors whose dims
	 * disagree with the batch are dropped and re-embedded once. When
	 * `timeoutMs` is given, each miss batch races that budget so a hung
	 * provider resolves a typed timeout instead of wedging the caller.
	 */
	async getOrEmbed(
		port: AiProviderPort,
		texts: readonly string[],
		timeoutMs?: number,
	): Promise<Result<readonly Float32Array[], AiError>> {
		const embedOnce = async (
			batch: readonly string[],
		): Promise<Result<readonly Float32Array[], AiError>> => {
			if (timeoutMs === undefined) return port.embed(batch);
			const raced = await raceWithTimeout(port.embed(batch), timeoutMs);
			return raced.ok ? raced.value : raced;
		};
		const modelId = port.modelId;
		if (modelId === '') return errAi({ kind: 'unavailable', reason: DISABLED_REASON });
		const results: (Float32Array | null)[] = texts.map(() => null);
		let expectedDims: number | undefined;
		let misses: { index: number; text: string }[] = [];
		for (let i = 0; i < texts.length; i += 1) {
			const text = texts[i] as string;
			const hit = await this.get(modelId, text);
			if (hit !== null && (expectedDims === undefined || hit.length === expectedDims)) {
				expectedDims ??= hit.length;
				results[i] = hit;
			} else {
				if (hit !== null) {
					await this.store.delete(embeddingKey(modelId, text)).catch(() => undefined);
				}
				misses.push({ index: i, text });
			}
		}
		if (misses.length === 0) return okAi(results as Float32Array[]);
		let embedded = await embedOnce(misses.map((m) => m.text));
		if (!embedded.ok) return embedded;
		if (
			expectedDims !== undefined &&
			embedded.value.length > 0 &&
			(embedded.value[0] as Float32Array).length !== expectedDims
		) {
			// Dimension poisoning: cached hits disagree with the live model.
			// Drop the cache side and re-embed everything once at the live dims.
			for (let i = 0; i < texts.length; i += 1) {
				if (results[i] !== null) {
					await this.store.delete(embeddingKey(modelId, texts[i] as string)).catch(() => undefined);
					results[i] = null;
				}
			}
			misses = texts.map((text, index) => ({ index, text }));
			embedded = await embedOnce(texts);
			if (!embedded.ok) return embedded;
		}
		if (embedded.value.length !== misses.length) {
			return errAi({ kind: 'malformed', message: 'malformed provider response' });
		}
		// Empty/zero-norm/non-finite live vectors are a typed miss for the
		// whole batch: refuse them (and cache none) instead of poisoning
		// rows or manufacturing a semantic-unrelated verdict downstream.
		if (!embedded.value.every((vector) => isUsableVector(vector))) {
			return errAi({ kind: 'malformed', message: 'malformed provider response' });
		}
		for (let j = 0; j < misses.length; j += 1) {
			const miss = misses[j] as { index: number; text: string };
			const vector = embedded.value[j] as Float32Array;
			results[miss.index] = vector;
			await this.put(modelId, miss.text, vector);
		}
		return okAi(results as Float32Array[]);
	}

	close(): void {
		this.store.close();
	}
}

/** Injection seams for {@link openEmbeddingCache}. */
export interface OpenEmbeddingCacheOptions extends EmbeddingCacheOptions {
	open?: typeof openDB;
	timeoutMs?: number;
}

/**
 * Opens (or creates) the per-vault embeddings database. A blocked or failed
 * open races the 5 s timeout and degrades to a memory-only cache instead of
 * stalling setup — the same discipline as the index store.
 */
export async function openEmbeddingCache(
	name: string,
	options: OpenEmbeddingCacheOptions = {},
): Promise<EmbeddingCache> {
	const { open = openDB, log, timeoutMs = EMBEDDING_OPEN_TIMEOUT_MS, ...cacheOptions } = options;
	let db: IDBPDatabase<EmbeddingDb> | null = null;
	try {
		const opening = open<EmbeddingDb>(name, EMBEDDING_SCHEMA_VERSION, {
			upgrade(database, oldVersion, _newVersion, _transaction) {
				if (oldVersion !== 0 && oldVersion !== EMBEDDING_SCHEMA_VERSION) {
					for (const store of Array.from(database.objectStoreNames)) {
						database.deleteObjectStore(store);
					}
				}
				if (!database.objectStoreNames.contains('embeddings')) {
					database
						.createObjectStore('embeddings', { keyPath: 'key' })
						.createIndex('by-updatedAt', 'updatedAt');
				}
			},
			blocked() {
				log?.('embedding cache upgrade blocked');
			},
		});
		db = await raceOpenTimeout(opening, timeoutMs);
		if (db === null) {
			log?.('embedding cache open timed out; memory-only');
			return EmbeddingCache.memory({ log, ...cacheOptions });
		}
		return new EmbeddingCache(new IndexedDbEmbeddingStore(db), { log, ...cacheOptions });
	} catch {
		log?.('embedding cache unavailable; memory-only');
		return EmbeddingCache.memory({ log, ...cacheOptions });
	}
}
