import { readFileSync } from 'node:fs';
import { openDB, type IDBPDatabase, type OpenDBCallbacks } from 'idb';
import { describe, expect, it, vi } from 'vitest';
import {
	INDEX_DB_PREFIX,
	vaultDbName,
} from '../../src/infra/indexedDbIndex';
import {
	MementoStore,
	MementoStoreError,
	REPAIR_DB_PREFIX,
	REPAIR_SCHEMA_VERSION,
	openRepairDb,
	repairDbName,
	type OpenRepairOptions,
	type RepairDb,
} from '../../src/infra/mementoStore';
import {
	MEMENTO_SCHEMA_VERSION,
	mementoFileFor,
	type BatchReport,
	type MementoBatch,
} from '../../src/core/repair/repairPlan';

/** Deletes a database so one test's persisted state cannot leak into another. */
async function deleteDb(name: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const request = indexedDB.deleteDatabase(name);
		request.onsuccess = () => resolve();
		request.onerror = () =>
			reject(request.error instanceof Error ? request.error : new Error(String(request.error)));
	});
}

/** One valid journal record with overridable fields. */
function batch(batchId: string, overrides: Partial<MementoBatch> = {}): MementoBatch {
	return {
		batchId,
		schemaVersion: MEMENTO_SCHEMA_VERSION,
		createdAt: 1,
		lastAccessedAt: 1,
		state: 'prepared',
		reason: { suggestionKind: 'add-reciprocal' },
		files: [mementoFileFor('notes/A.md', 'A before', 'A after')],
		...overrides,
	};
}

/** Opens a store or fails the test loudly. */
async function openStore(name: string, options: OpenRepairOptions = {}): Promise<MementoStore> {
	const store = await openRepairDb(name, options);
	if (!store) throw new Error(`expected ${name} to open`);
	return store;
}

/** One stubbed IDB transaction, shaped like the index store's failure stubs. */
interface StubTransaction {
	store: {
		put?: (value: unknown) => Promise<unknown>;
		get?: (key: unknown) => Promise<unknown>;
		delete?: (key: unknown) => Promise<unknown>;
		getAll?: () => Promise<unknown[]>;
		openCursor?: () => Promise<unknown>;
		index?: (name: string) => { openCursor: () => Promise<unknown> };
	};
	done: Promise<unknown>;
}

/** A transaction whose only write rejects with a quota error. */
function quotaTransaction(): StubTransaction {
	const quota = new DOMException('full', 'QuotaExceededError');
	return { store: { put: () => Promise.reject(quota) }, done: Promise.resolve() };
}

/** A transaction that behaves like an empty, healthy store. */
function healthyTransaction(overrides: Partial<StubTransaction['store']> = {}): StubTransaction {
	return {
		store: {
			put: () => Promise.resolve(1),
			get: () => Promise.resolve(undefined),
			delete: () => Promise.resolve(),
			getAll: () => Promise.resolve([]),
			openCursor: () => Promise.resolve(null),
			index: () => ({ openCursor: () => Promise.resolve(null) }),
			...overrides,
		},
		done: Promise.resolve(),
	};
}

/** A transaction whose least-recently-accessed cursor yields exactly one record. */
function evictingTransaction(): StubTransaction {
	const cursor = {
		value: batch('old'),
		delete: () => Promise.resolve(),
		continue: () => Promise.resolve(null),
	};
	return healthyTransaction({ index: () => ({ openCursor: () => Promise.resolve(cursor) }) });
}

/** A stub database handing out the given transactions in order; extra calls fail loudly. */
function stubDb(...transactions: StubTransaction[]): IDBPDatabase<RepairDb> {
	const queue = [...transactions];
	return {
		transaction: () => {
			const next = queue.shift();
			if (!next) throw new Error('unexpected transaction');
			return next;
		},
	} as unknown as IDBPDatabase<RepairDb>;
}

describe('repairDbName', () => {
	it('prefixes the name and is deterministic for one base path', () => {
		const name = repairDbName('C:/Vaults/Notes', true);
		expect(name.startsWith(REPAIR_DB_PREFIX)).toBe(true);
		expect(repairDbName('C:/Vaults/Notes', true)).toBe(name);
	});

	it('folds case on Windows so C:\\Vault\\ and c:/vault share one database', () => {
		expect(repairDbName('C:\\Vault\\', true)).toBe(repairDbName('c:/vault', true));
	});

	it('keeps case significance on POSIX so C:/Vault and c:/vault differ', () => {
		expect(repairDbName('C:/Vault', false)).not.toBe(repairDbName('c:/vault', false));
	});

	it('normalizes trailing separators and backslashes', () => {
		expect(repairDbName('C:/Vault///', true)).toBe(repairDbName('C:/Vault', true));
		expect(repairDbName('C:\\Vault', true)).toBe(repairDbName('C:/Vault', true));
	});

	it('gives distinct paths distinct database names', () => {
		expect(repairDbName('C:/Vault/One', true)).not.toBe(repairDbName('C:/Vault/Two', true));
	});

	it('reuses the index identity under the repair namespace', () => {
		const index = vaultDbName('C:/Vault', true);
		expect(repairDbName('C:/Vault', true)).toBe(
			REPAIR_DB_PREFIX + index.slice(INDEX_DB_PREFIX.length),
		);
	});
});

describe('MementoStore durability', () => {
	it('keeps a prepared batch durable across close and reopen', async () => {
		const name = 'sgh-test-memento-durable';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			const record = batch('b1', {
				files: [
					mementoFileFor('notes/A.md', 'A before', 'A after'),
					mementoFileFor('notes/B.md', 'B before', 'B after'),
				],
			});
			await store.prepare(record);
			store.close();

			const reopened = await openStore(name);
			const loaded = await reopened.load('b1');
			reopened.close();

			expect(loaded?.state).toBe('prepared');
			expect(loaded?.reason).toEqual(record.reason);
			expect(loaded?.files).toEqual(record.files);
		} finally {
			await deleteDb(name);
		}
	});

	it('always journals a prepared batch, never an already-applied state', async () => {
		const name = 'sgh-test-memento-prepared-only';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			await store.prepare(batch('b1', { state: 'applied', schemaVersion: 7 }));
			const loaded = await store.load('b1');
			store.close();
			expect(loaded?.state).toBe('prepared');
			expect(loaded?.schemaVersion).toBe(MEMENTO_SCHEMA_VERSION);
		} finally {
			await deleteDb(name);
		}
	});

	it('persists every state transition and its report message', async () => {
		const name = 'sgh-test-memento-transitions';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			await store.prepare(batch('b1'));

			await store.markApplied('b1');
			expect((await store.load('b1'))?.state).toBe('applied');

			await store.markUndone('b1');
			expect((await store.load('b1'))?.state).toBe('undone');

			const rolledBack: BatchReport = {
				batchId: 'b1',
				state: 'rolled-back',
				files: [{ path: 'notes/A.md', outcome: 'rolled-back' }],
				message: 'write failed',
			};
			await store.markRolledBack('b1', rolledBack);
			const afterRollback = await store.load('b1');
			expect(afterRollback?.state).toBe('rolled-back');
			expect(afterRollback?.lastError).toBe('write failed');

			const partial: BatchReport = {
				batchId: 'b1',
				state: 'partial',
				files: [{ path: 'notes/A.md', outcome: 'conflict' }],
			};
			await store.markPartial('b1', partial);
			const afterPartial = await store.load('b1');
			expect(afterPartial?.state).toBe('partial');
			expect(afterPartial?.lastError).toBe('notes/A.md: conflict');

			await store.markApplied('b1');
			expect((await store.load('b1'))?.lastError).toBeUndefined();
			store.close();
		} finally {
			await deleteDb(name);
		}
	});

	it('touches lastAccessedAt on load and on every transition', async () => {
		const name = 'sgh-test-memento-touch';
		await deleteDb(name);
		try {
			let tick = 0;
			const store = await openStore(name, { now: () => ++tick });
			await store.prepare(batch('b1'));
			expect((await store.load('b1'))?.lastAccessedAt).toBe(2);
			await store.markApplied('b1');
			expect((await store.load('b1'))?.lastAccessedAt).toBe(4);
			store.close();
		} finally {
			await deleteDb(name);
		}
	});
});

describe('MementoStore validated reads', () => {
	it('drops, reports and deletes a record that fails the schema', async () => {
		const name = 'sgh-test-memento-corrupt';
		await deleteDb(name);
		try {
			const seeded = await openStore(name);
			seeded.close();
			const raw = await openDB<RepairDb>(name, REPAIR_SCHEMA_VERSION);
			await raw.put('batches', { batchId: 'bad', state: 'nope' } as unknown as MementoBatch);
			raw.close();

			const store = await openStore(name);
			const first = await store.load('bad');
			const second = await store.load('bad');
			store.close();

			expect(first).toBeNull();
			expect(second).toBeNull();
			// Reported exactly once: the invalid row is gone after the first read.
			expect(store.dropped).toEqual(['bad']);
		} finally {
			await deleteDb(name);
		}
	});

	it('drops a record whose per-record schemaVersion is stale', async () => {
		const name = 'sgh-test-memento-stale-record';
		await deleteDb(name);
		try {
			const seeded = await openStore(name);
			seeded.close();
			const raw = await openDB<RepairDb>(name, REPAIR_SCHEMA_VERSION);
			await raw.put('batches', batch('stale', { schemaVersion: 99 }));
			raw.close();

			const store = await openStore(name);
			const loaded = await store.load('stale');
			store.close();
			expect(loaded).toBeNull();
			expect(store.dropped).toEqual(['stale']);
		} finally {
			await deleteDb(name);
		}
	});

	it('drops a record whose images disagree with their own hashes, never trusting it', async () => {
		const name = 'sgh-test-memento-tampered-load';
		await deleteDb(name);
		try {
			const seeded = await openStore(name);
			seeded.close();
			const raw = await openDB<RepairDb>(name, REPAIR_SCHEMA_VERSION);
			await raw.put(
				'batches',
				batch('tampered', {
					state: 'applied',
					files: [
						{
							path: 'notes/A.md',
							before: 'A before',
							after: 'A after',
							beforeHash: 'deadbeef',
							afterHash: 'deadbeef',
						},
					],
				}),
			);
			raw.close();

			const store = await openStore(name);
			const loaded = await store.load('tampered');
			store.close();

			expect(loaded).toBeNull();
			expect(store.dropped).toEqual(['tampered']);
		} finally {
			await deleteDb(name);
		}
	});

	it('drops every store when the database version changes', async () => {
		const name = 'sgh-test-memento-version-gate';
		await deleteDb(name);
		try {
			const first = await openStore(name);
			await first.prepare(batch('b1'));
			first.close();

			const log = vi.fn();
			const second = await openStore(name, { version: 2, log });
			const loaded = await second.load('b1');
			second.close();

			expect(loaded).toBeNull();
			expect(log).toHaveBeenCalledWith(expect.stringContaining('schema changed'));
		} finally {
			await deleteDb(name);
		}
	});
});

describe('MementoStore eviction', () => {
	it('evicts the least-recently-accessed batch, not the oldest', async () => {
		const name = 'sgh-test-memento-lru';
		await deleteDb(name);
		try {
			let tick = 0;
			const store = await openStore(name, { maxBatches: 2, now: () => ++tick });
			await store.prepare(batch('b1'));
			await store.prepare(batch('b2'));
			// b1 is older but more recently used than b2: b2 must be the victim.
			await store.load('b1');
			await store.prepare(batch('b3'));

			expect(await store.load('b2')).toBeNull();
			expect(await store.load('b1')).not.toBeNull();
			expect(await store.load('b3')).not.toBeNull();
			store.close();
		} finally {
			await deleteDb(name);
		}
	});

	it('evicts by the byte cap in least-recently-accessed order', async () => {
		const name = 'sgh-test-memento-byte-cap';
		await deleteDb(name);
		try {
			let tick = 0;
			const store = await openStore(name, {
				maxBatches: 50,
				maxBytes: 250,
				now: () => ++tick,
				sizeOf: () => 100,
			});
			await store.prepare(batch('b1'));
			await store.prepare(batch('b2'));
			await store.load('b1');
			await store.prepare(batch('b3'));

			expect(await store.load('b2')).toBeNull();
			expect(await store.load('b1')).not.toBeNull();

			await store.prepare(batch('b4'));
			expect(await store.load('b3')).toBeNull();
			expect(await store.load('b1')).not.toBeNull();
			expect(await store.load('b4')).not.toBeNull();
			store.close();
		} finally {
			await deleteDb(name);
		}
	});

	it('applies the default caps from the repair constants', async () => {
		const name = 'sgh-test-memento-default-caps';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			for (let index = 1; index <= 51; index += 1) {
				await store.prepare(batch(`b${index}`));
			}
			expect(await store.load('b1')).toBeNull();
			for (let index = 2; index <= 51; index += 1) {
				expect(await store.load(`b${index}`)).not.toBeNull();
			}
			store.close();
		} finally {
			await deleteDb(name);
		}
	});
});

describe('MementoStore quota handling', () => {
	it('evicts the least-recently-accessed batch and retries once on quota', async () => {
		const db = stubDb(
			quotaTransaction(),
			evictingTransaction(),
			healthyTransaction(),
			healthyTransaction(),
		);
		const store = new MementoStore(db);
		await expect(store.prepare(batch('b1'))).resolves.toBeUndefined();
		expect(store.status).toBe('active');
	});

	it('rejects with a typed error when quota persists after the retry', async () => {
		const db = stubDb(quotaTransaction(), evictingTransaction(), quotaTransaction());
		const store = new MementoStore(db);
		const failure = store.prepare(batch('b1'));
		await expect(failure).rejects.toBeInstanceOf(MementoStoreError);
		await expect(failure).rejects.toMatchObject({ kind: 'quota' });
		expect(store.status).toBe('disabled');
	});

	it('rejects with a typed error when nothing can be evicted', async () => {
		const db = stubDb(quotaTransaction(), healthyTransaction());
		const store = new MementoStore(db);
		await expect(store.prepare(batch('b1'))).rejects.toMatchObject({ kind: 'quota' });
		expect(store.status).toBe('disabled');
	});

	it('propagates a transaction commit rejection instead of swallowing it', async () => {
		const aborted = new Error('aborted');
		const db = stubDb({ store: { put: () => Promise.resolve(1) }, done: Promise.reject(aborted) });
		const store = new MementoStore(db);
		await expect(store.prepare(batch('b1'))).rejects.toBe(aborted);
	});
});

describe('MementoStore crash recovery', () => {
	it('classifies an all-after batch as applied and persists the state', async () => {
		const name = 'sgh-test-memento-recovery-applied';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			await store.prepare(
				batch('b1', {
					files: [
						mementoFileFor('notes/A.md', 'A before', 'A after'),
						mementoFileFor('notes/B.md', 'B before', 'B after'),
					],
				}),
			);
			const contents = new Map([
				['notes/A.md', 'A after'],
				['notes/B.md', 'B after'],
			]);
			const summaries = await store.scanPrepared(
				async (path) => contents.get(path) ?? 'unexpected',
			);
			const loaded = await store.load('b1');
			store.close();

			expect(summaries).toEqual([
				{
					batchId: 'b1',
					state: 'applied',
					files: [
						{ path: 'notes/A.md', outcome: 'applied' },
						{ path: 'notes/B.md', outcome: 'applied' },
					],
				},
			]);
			expect(loaded?.state).toBe('applied');
		} finally {
			await deleteDb(name);
		}
	});

	it('keeps an all-before batch prepared: nothing was applied', async () => {
		const name = 'sgh-test-memento-recovery-not-applied';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			await store.prepare(batch('b1'));
			const summaries = await store.scanPrepared(async () => 'A before');
			const loaded = await store.load('b1');
			store.close();

			expect(summaries[0]?.state).toBe('prepared');
			expect(summaries[0]?.files).toEqual([{ path: 'notes/A.md', outcome: 'not-applied' }]);
			expect(loaded?.state).toBe('prepared');
		} finally {
			await deleteDb(name);
		}
	});

	it('classifies a mixed batch as partial with a per-file summary', async () => {
		const name = 'sgh-test-memento-recovery-partial';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			await store.prepare(
				batch('b1', {
					files: [
						mementoFileFor('notes/A.md', 'A before', 'A after'),
						mementoFileFor('notes/B.md', 'B before', 'B after'),
					],
				}),
			);
			const contents = new Map([
				['notes/A.md', 'A after'],
				['notes/B.md', 'B before'],
			]);
			const summaries = await store.scanPrepared(
				async (path) => contents.get(path) ?? 'unexpected',
			);
			const loaded = await store.load('b1');
			store.close();

			expect(summaries[0]?.state).toBe('partial');
			expect(summaries[0]?.files).toEqual([
				{ path: 'notes/A.md', outcome: 'applied' },
				{ path: 'notes/B.md', outcome: 'not-applied' },
			]);
			expect(loaded?.state).toBe('partial');
			expect(loaded?.lastError).toContain('crash recovery');
		} finally {
			await deleteDb(name);
		}
	});

	it('classifies a file matching neither image, or an unreadable file, as conflict', async () => {
		const name = 'sgh-test-memento-recovery-conflict';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			await store.prepare(
				batch('b1', {
					files: [
						mementoFileFor('notes/A.md', 'A before', 'A after'),
						mementoFileFor('notes/B.md', 'B before', 'B after'),
					],
				}),
			);
			const summaries = await store.scanPrepared(async (path) => {
				if (path === 'notes/B.md') throw new Error('file is gone');
				return 'something else entirely';
			});
			store.close();

			expect(summaries[0]?.files).toEqual([
				{ path: 'notes/A.md', outcome: 'conflict' },
				{ path: 'notes/B.md', outcome: 'conflict' },
			]);
			expect(summaries[0]?.state).toBe('partial');
		} finally {
			await deleteDb(name);
		}
	});

	it('drops a hash-mismatched record before it can be classified, instead of trusting it', async () => {
		const name = 'sgh-test-memento-recovery-tampered';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			await store.prepare(
				batch('b1', {
					files: [
						{
							path: 'notes/A.md',
							before: 'A before',
							after: 'A after',
							beforeHash: 'deadbeef',
							afterHash: 'deadbeef',
						},
					],
				}),
			);
			const summaries = await store.scanPrepared(async () => 'A after');
			store.close();
			expect(summaries).toEqual([]);
			expect(store.dropped).toContain('b1');
		} finally {
			await deleteDb(name);
		}
	});

	it('scanPrepared without a reader returns only prepared batches', async () => {
		const name = 'sgh-test-memento-scan';
		await deleteDb(name);
		try {
			const store = await openStore(name);
			await store.prepare(batch('b1'));
			await store.prepare(batch('b2'));
			await store.markApplied('b2');
			const prepared = await store.scanPrepared();
			store.close();
			expect(prepared.map((entry) => entry.batchId)).toEqual(['b1']);
		} finally {
			await deleteDb(name);
		}
	});
});

describe('openRepairDb failure modes', () => {
	it('returns null when the database cannot be opened', async () => {
		const open = (async () => {
			throw new Error('nope');
		}) as unknown as typeof openDB;

		await expect(openRepairDb('sgh-test-memento-open-failure', { open })).resolves.toBeNull();
	});

	it('degrades to null when a blocked open never settles', async () => {
		const open = (() => new Promise(() => undefined)) as unknown as typeof openDB;
		const log = vi.fn();

		await expect(
			openRepairDb('sgh-test-memento-open-hang', { open, log, timeoutMs: 5 }),
		).resolves.toBeNull();
		expect(log).toHaveBeenCalled();
	});

	it('closes on blocking, logs on blocked and disables persistence on terminated', async () => {
		let callbacks: OpenDBCallbacks<unknown> | undefined;
		const close = vi.fn();
		const stubDb = { close } as unknown as IDBPDatabase<RepairDb>;
		const open = (async (_name: string, _version?: number, callback?: OpenDBCallbacks<unknown>) => {
			callbacks = callback;
			return stubDb;
		}) as unknown as typeof openDB;
		const log = vi.fn();

		const store = await openRepairDb('sgh-test-memento-callbacks', { open, log });
		expect(store).not.toBeNull();
		if (!callbacks) throw new Error('expected the open callbacks to be captured');

		callbacks.blocking?.(1, 2, {} as IDBVersionChangeEvent);
		expect(close).toHaveBeenCalled();

		callbacks.blocked?.(1, 2, {} as IDBVersionChangeEvent);
		expect(log).toHaveBeenCalled();

		callbacks.terminated?.();
		expect(store?.status).toBe('unavailable');
	});

	it('never references a vault adapter, obsidian, or the synced settings file', () => {
		const source = readFileSync('src/infra/mementoStore.ts', 'utf8');
		expect(source).not.toMatch(/vault\.adapter/);
		expect(source).not.toMatch(/from ['"]obsidian['"]/);
		expect(source).not.toContain('data.json');
	});
});
