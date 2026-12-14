/**
 * RED stub of the durable memento journal: every member exists so the tests can
 * load, and every member is inert so their assertions fail for the right reason.
 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
	BatchReport,
	MementoBatch,
	MementoPort,
	MementoState,
} from '../core/repair/repairPlan';
import type { PersistenceStatus } from './indexedDbIndex';

/** Namespace of every repair database name: one database per vault. */
export const REPAIR_DB_PREFIX = 'sgh-repair::';

/** Shape version of the persisted batch store; a mismatch drops the history. */
export const REPAIR_SCHEMA_VERSION = 1;

/** The two stores: a version stamp in `meta`, validated batches in `batches`. */
export interface RepairDb extends DBSchema {
	meta: { key: string; value: unknown };
	batches: {
		key: string;
		value: MementoBatch;
		indexes: { 'by-createdAt': number; 'by-lastAccessedAt': number };
	};
}

/** How one journaled file looks now, by exact content comparison. */
export type MementoFileClassification = 'applied' | 'not-applied' | 'conflict';

/** One file's crash classification. */
export interface MementoFileRecovery {
	readonly path: string;
	readonly outcome: MementoFileClassification;
}

/** One prepared batch's crash classification. */
export interface MementoRecoverySummary {
	readonly batchId: string;
	readonly state: MementoState;
	readonly files: readonly MementoFileRecovery[];
}

/** Reads the current content of a vault-relative path (the caller owns vault access). */
export type MementoContentReader = (path: string) => Promise<string>;

/** Constructor seams: caps, clock and log sink are all injected. */
export interface MementoStoreOptions {
	maxBatches?: number;
	maxBytes?: number;
	now?: () => number;
	sizeOf?: (batch: MementoBatch) => number;
	log?: (message: string) => void;
}

/** Open seams: the store options plus the database version, opener and timeout. */
export interface OpenRepairOptions extends MementoStoreOptions {
	version?: number;
	open?: typeof openDB;
	timeoutMs?: number;
}

/** Typed memento failure: the caller must not perform a vault write. */
export class MementoStoreError extends Error {
	constructor(
		readonly kind: 'quota' | 'unavailable',
		message: string,
		options?: { cause?: unknown },
	) {
		super(message, options);
		this.name = 'MementoStoreError';
	}
}

/** RED stub: no persistence, no eviction, no recovery. */
export class MementoStore implements MementoPort {
	constructor(_db: IDBPDatabase<RepairDb>, _options: MementoStoreOptions = {}) {}

	get status(): PersistenceStatus {
		return 'active';
	}

	get dropped(): readonly string[] {
		return [];
	}

	markUnavailable(): void {}

	async prepare(_batch: MementoBatch): Promise<void> {}

	async markApplied(_batchId: string): Promise<void> {}

	async markUndone(_batchId: string): Promise<void> {}

	async markRolledBack(_batchId: string, _report: BatchReport): Promise<void> {}

	async markPartial(_batchId: string, _report: BatchReport): Promise<void> {}

	scanPrepared(): Promise<readonly MementoBatch[]>;
	scanPrepared(read: MementoContentReader): Promise<readonly MementoRecoverySummary[]>;
	async scanPrepared(
		_read?: MementoContentReader,
	): Promise<readonly MementoBatch[] | readonly MementoRecoverySummary[]> {
		return [];
	}

	async load(_batchId: string): Promise<MementoBatch | null> {
		return null;
	}

	async evictToCaps(): Promise<readonly string[]> {
		return [];
	}

	close(): void {}
}

/** The per-vault database name (RED: no identity yet). */
export function repairDbName(_basePath: string, _isWindows: boolean): string {
	return REPAIR_DB_PREFIX;
}

/** Opens one vault's repair database (RED: always a stub store). */
export async function openRepairDb(
	_name: string,
	_options: OpenRepairOptions = {},
): Promise<MementoStore | null> {
	return new MementoStore({} as IDBPDatabase<RepairDb>);
}
