import { readFileSync } from 'node:fs';
import { openDB, type IDBPDatabase, type OpenDBCallbacks } from 'idb';
import { describe, expect, it, vi } from 'vitest';
import {
	INDEX_DB_PREFIX,
	IndexedDbIndex,
	isQuotaError,
	openIndexDb,
	vaultDbName,
	type HealerDb,
	type NoteIndexRow,
} from '../../src/infra/indexedDbIndex';
import type { TypedEdge } from '../../src/model/graph';

const edge: TypedEdge = {
	source: 'a.md',
	target: 'b.md',
	kind: 'explicit',
	confidence: 1,
	linktext: 'b',
	provenance: 'body',
	resolved: true,
};

const row = (path: string, updatedAt: number): NoteIndexRow => ({
	path,
	mtime: 1_000,
	size: 42,
	updatedAt,
	edges: [edge],
});

/** Deletes a database so one test's persisted state cannot leak into another. */
async function deleteDb(name: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const request = indexedDB.deleteDatabase(name);
		request.onsuccess = () => resolve();
		request.onerror = () => reject(request.error instanceof Error ? request.error : new Error(String(request.error)));
	});
}

describe('vaultDbName', () => {
	it('prefixes the name and is deterministic for one base path', () => {
		const name = vaultDbName('C:/Vaults/Notes', true);
		expect(name.startsWith(INDEX_DB_PREFIX)).toBe(true);
		expect(vaultDbName('C:/Vaults/Notes', true)).toBe(name);
	});

	it('folds case on Windows so C:\\Vault\\ and c:/vault share one database', () => {
		expect(vaultDbName('C:\\Vault\\', true)).toBe(vaultDbName('c:/vault', true));
	});

	it('keeps case significance on POSIX so C:/Vault and c:/vault differ', () => {
		expect(vaultDbName('C:/Vault', false)).not.toBe(vaultDbName('c:/vault', false));
	});

	it('normalizes trailing separators and backslashes', () => {
		expect(vaultDbName('C:/Vault///', true)).toBe(vaultDbName('C:/Vault', true));
		expect(vaultDbName('C:\\Vault', true)).toBe(vaultDbName('C:/Vault', true));
	});

	it('gives distinct paths distinct database names', () => {
		expect(vaultDbName('C:/Vault/One', true)).not.toBe(vaultDbName('C:/Vault/Two', true));
	});
});

describe('IndexedDbIndex round-trip', () => {
	it('round-trips rows and meta across close and reopen', async () => {
		const name = 'sgh-test-roundtrip';
		await deleteDb(name);
		try {
			const index = await openIndexDb(name);
			expect(index).not.toBeNull();
			if (!index) throw new Error('expected an open index');

			const rows = [row('a.md', 10), row('b.md', 20)];
			await index.putBatch(rows);
			const loaded = await index.loadAll();
			expect(loaded.dropped).toEqual([]);
			expect(loaded.rows.sort((left, right) => left.path.localeCompare(right.path))).toEqual(rows);

			const meta = { schemaVersion: 1, analyzedAt: 5 };
			await index.writeMeta(meta);
			await expect(index.readMeta()).resolves.toEqual(meta);

			index.close();

			const reopened = await openIndexDb(name);
			expect(reopened).not.toBeNull();
			if (!reopened) throw new Error('expected the database to reopen');

			const again = await reopened.loadAll();
			expect(again.dropped).toEqual([]);
			expect(again.rows.sort((left, right) => left.path.localeCompare(right.path))).toEqual(rows);
			await expect(reopened.readMeta()).resolves.toEqual(meta);
			reopened.close();
		} finally {
			await deleteDb(name);
		}
	});

	it('deletes exactly the named rows and clears both stores', async () => {
		const name = 'sgh-test-delete-clear';
		await deleteDb(name);
		try {
			const index = await openIndexDb(name);
			expect(index).not.toBeNull();
			if (!index) throw new Error('expected an open index');

			await index.putBatch([row('a.md', 10), row('b.md', 20), row('c.md', 30)]);
			const meta = { schemaVersion: 1, analyzedAt: 7 };
			await index.writeMeta(meta);

			// Exactly the named row disappears: the other rows and the meta record survive.
			await index.deleteBatch(['b.md']);
			const remaining = await index.loadAll();
			expect(remaining.dropped).toEqual([]);
			expect(remaining.rows.map((entry) => entry.path).sort()).toEqual(['a.md', 'c.md']);
			await expect(index.readMeta()).resolves.toEqual(meta);

			// clear() empties both stores: no rows remain and both meta keys are gone, so the
			// schema parse fails to null.
			await index.clear();
			await expect(index.loadAll()).resolves.toEqual({ rows: [], dropped: [] });
			await expect(index.readMeta()).resolves.toBeNull();

			index.close();
		} finally {
			await deleteDb(name);
		}
	});
});

describe('IndexedDbIndex version gate', () => {
	it('drops every store when the schema version changes', async () => {
		const name = 'sgh-test-version-gate';
		await deleteDb(name);
		try {
			const first = await openIndexDb(name);
			if (!first) throw new Error('expected an open index');
			await first.putBatch([row('a.md', 1)]);
			await first.writeMeta({ schemaVersion: 1, analyzedAt: 3 });
			first.close();

			const second = await openIndexDb(name, { version: 2 });
			expect(second).not.toBeNull();
			if (!second) throw new Error('expected the upgraded database to open');

			// An incompatible shape is dropped, never migrated: no row from version 1 survives.
			const loaded = await second.loadAll();
			expect(loaded.rows).toHaveLength(0);
			expect(loaded.dropped).toHaveLength(0);
			await expect(second.readMeta()).resolves.toEqual({ schemaVersion: 2, analyzedAt: null });
			second.close();
		} finally {
			await deleteDb(name);
		}
	});
});

describe('IndexedDbIndex recovery and failure modes', () => {
	it('drops, reports and deletes a malformed persisted row', async () => {
		const name = 'sgh-test-corrupt-row';
		await deleteDb(name);
		try {
			const seeded = await openIndexDb(name);
			if (!seeded) throw new Error('expected an open index');
			seeded.close();

			const raw = await openDB(name);
			await raw.put('notes', {
				path: 'bad.md',
				mtime: 1,
				size: 1,
				updatedAt: 1,
				edges: [{ bogus: true }],
			});
			raw.close();

			const index = await openIndexDb(name);
			if (!index) throw new Error('expected the database to reopen');

			const first = await index.loadAll();
			expect(first.dropped).toEqual(['bad.md']);
			expect(first.rows).toEqual([]);

			// The invalid row was deleted, so a second pass reports nothing to rebuild.
			const second = await index.loadAll();
			expect(second.dropped).toEqual([]);
			expect(second.rows).toEqual([]);
			index.close();
		} finally {
			await deleteDb(name);
		}
	});

	it('returns null when the database cannot be opened', async () => {
		const open = (async () => {
			throw new Error('nope');
		}) as unknown as typeof openDB;

		await expect(openIndexDb('sgh-test-open-failure', { open })).resolves.toBeNull();
	});

	it('degrades to null when a blocked open never settles', async () => {
		const open = (() => new Promise(() => undefined)) as unknown as typeof openDB;
		const log = vi.fn();

		await expect(openIndexDb('sgh-test-open-hang', { open, log, timeoutMs: 5 })).resolves.toBeNull();
		expect(log).toHaveBeenCalled();
	});

	it('closes on blocking, logs on blocked and disables persistence on terminated', async () => {
		let callbacks: OpenDBCallbacks<unknown> | undefined;
		const close = vi.fn();
		const stubDb = { close } as unknown as IDBPDatabase<unknown>;
		const open = (async (
			_name: string,
			_version?: number,
			callback?: OpenDBCallbacks<unknown>,
		) => {
			callbacks = callback;
			return stubDb;
		}) as unknown as typeof openDB;
		const log = vi.fn();

		const index = await openIndexDb('sgh-test-callbacks', { open, log });
		expect(index).not.toBeNull();
		if (!callbacks) throw new Error('expected the open callbacks to be captured');

		callbacks.blocking?.(1, 2, {} as IDBVersionChangeEvent);
		expect(close).toHaveBeenCalled();

		callbacks.blocked?.(1, 2, {} as IDBVersionChangeEvent);
		expect(log).toHaveBeenCalled();

		callbacks.terminated?.();
		expect(index?.status).toBe('unavailable');
	});

	it('classifies quota errors and disables persistence on a quota rejection', async () => {
		const quota = new DOMException('full', 'QuotaExceededError');
		expect(isQuotaError(quota)).toBe(true);
		expect(isQuotaError(new Error('full'))).toBe(false);

		const stubDb = {
			transaction: () => ({
				store: { put: () => Promise.reject(quota) },
				done: Promise.resolve(),
			}),
		} as unknown as IDBPDatabase<HealerDb>;
		const index = new IndexedDbIndex(stubDb);

		await expect(index.putBatch([row('a.md', 1)])).rejects.toBe(quota);
		expect(index.status).toBe('disabled');
	});

	it('propagates a transaction commit rejection instead of swallowing it', async () => {
		const quota = new DOMException('full at commit', 'QuotaExceededError');
		const stubDb = {
			transaction: () => ({
				store: { put: () => Promise.resolve('ok') },
				// Every write resolves, but the transaction itself aborts at commit.
				done: Promise.reject(quota),
			}),
		} as unknown as IDBPDatabase<HealerDb>;
		const index = new IndexedDbIndex(stubDb);

		await expect(index.putBatch([row('a.md', 1)])).rejects.toBe(quota);
		expect(index.status).toBe('disabled');
	});

	it('rejects every store operation on an aborted transaction, with no unhandled rejection', async () => {
		// Each transaction() call mints a fresh rejected `done`, so the store's own
		// `done.catch` observer is attached in the same tick as the rejection.
		const double = {
			transaction: () => ({
				store: {
					put: () => Promise.resolve(1),
					delete: () => Promise.resolve(),
					openCursor: () => Promise.resolve(null),
				},
				objectStore: () => ({ clear: () => Promise.resolve() }),
				done: Promise.reject(new Error('aborted')),
			}),
		} as unknown as IDBPDatabase<HealerDb>;
		const index = new IndexedDbIndex(double);

		// The run itself fails on an unhandled rejection: these assertions are the proof
		// that every `transaction.done` observer exists.
		await expect(index.deleteBatch(['a.md'])).rejects.toThrow('aborted');
		await expect(index.writeMeta({ schemaVersion: 1, analyzedAt: null })).rejects.toThrow('aborted');
		await expect(index.clear()).rejects.toThrow('aborted');
		await expect(index.loadAll()).rejects.toThrow('aborted');
	});

	it('closes a connection that arrives after the open timeout', async () => {
		let resolveOpen: (connection: { close: () => void }) => void = () => undefined;
		const pending = new Promise<{ close: () => void }>((resolve) => {
			resolveOpen = resolve;
		});
		const open = (() => pending) as unknown as typeof openDB;
		const log = vi.fn();
		const lateClose = vi.fn();

		await expect(openIndexDb('sgh-test-late-open', { open, log, timeoutMs: 5 })).resolves.toBeNull();
		expect(log).toHaveBeenCalledWith('IndexedDB open timed out: continuing without persistence');

		// The connection nobody waits for any more must not leak.
		resolveOpen({ close: lateClose });
		await vi.waitFor(() => expect(lateClose).toHaveBeenCalled());
	});

	it('never references a vault adapter and imports nothing from obsidian', () => {
		const source = readFileSync('src/infra/indexedDbIndex.ts', 'utf8');
		expect(source).not.toMatch(/vault\.adapter/);
		expect(source).not.toMatch(/from ['"]obsidian['"]/);
	});
});
