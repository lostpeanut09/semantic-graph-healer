import { describe, expect, it } from 'vitest';
import {
	INDEX_DB_PREFIX,
	openIndexDb,
	vaultDbName,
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
		request.onerror = () => reject(request.error);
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
});
