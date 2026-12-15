import { describe, expect, it, vi } from 'vitest';
import { openDB } from 'idb';
import { SerialQueue } from '../../../src/infra/serialQueue';
import {
	REPAIR_SCHEMA_VERSION,
	openRepairDb,
	type RepairDb,
} from '../../../src/infra/mementoStore';
import { RepairExecutor } from '../../../src/core/repair/executor';
import { undoBatch } from '../../../src/core/repair/undo';
import {
	MEMENTO_SCHEMA_VERSION,
	appendManagedLink,
	mementoFileFor,
	type BatchReport,
	type HistoryEntry,
	type HistoryPort,
	type MementoBatch,
	type MementoPort,
	type RepairPlan,
} from '../../../src/core/repair/repairPlan';
import { createRepairVault } from '../../fixtures/repairVault';

/** In-memory journal implementing the port. */
class MemoryMemento implements MementoPort {
	readonly batches = new Map<string, MementoBatch>();
	readonly reports = new Map<string, BatchReport>();

	async prepare(batch: MementoBatch): Promise<void> {
		this.batches.set(batch.batchId, { ...batch, files: [...batch.files] });
	}

	async markApplied(batchId: string): Promise<void> {
		this.transition(batchId, 'applied');
	}

	async markUndone(batchId: string): Promise<void> {
		this.transition(batchId, 'undone');
	}

	async markRolledBack(batchId: string, report: BatchReport): Promise<void> {
		this.reports.set(batchId, report);
		this.transition(batchId, 'rolled-back');
	}

	async markPartial(batchId: string, report: BatchReport): Promise<void> {
		this.reports.set(batchId, report);
		this.transition(batchId, 'partial');
	}

	async scanPrepared(): Promise<readonly MementoBatch[]> {
		return [...this.batches.values()].filter((batch) => batch.state === 'prepared');
	}

	async load(batchId: string): Promise<MementoBatch | null> {
		return this.batches.get(batchId) ?? null;
	}

	private transition(batchId: string, state: MementoBatch['state']): void {
		const batch = this.batches.get(batchId);
		if (batch === undefined) throw new Error(`no batch ${batchId}`);
		this.batches.set(batchId, { ...batch, state });
	}
}

/** Session history implementing the port. */
class MemoryHistory implements HistoryPort {
	readonly entries: HistoryEntry[] = [];

	record(entry: HistoryEntry): void {
		this.entries.push(entry);
	}

	list(): readonly HistoryEntry[] {
		return this.entries;
	}
}

/** Counts queue entries so "exactly once" is a measurement, not a claim. */
class CountingQueue extends SerialQueue {
	runs = 0;

	override run<T>(task: () => Promise<T>): Promise<T> {
		this.runs += 1;
		return super.run(task);
	}
}

function createHarness(options: { queue?: SerialQueue } = {}) {
	const fixture = createRepairVault();
	const queue = options.queue ?? new SerialQueue();
	const memento = new MemoryMemento();
	const history = new MemoryHistory();
	const executor = new RepairExecutor({
		queue,
		memento,
		history,
		vault: fixture.vault,
		now: () => 42,
	});
	return { fixture, queue, memento, history, executor };
}

/** Hand-built multi-file plan; the single-step planner cannot produce one. */
function twoFilePlan(batchId: string): RepairPlan {
	return {
		id: `plan-${batchId}`,
		batchId,
		reason: { suggestionKind: 'add-reciprocal' },
		steps: [
			{ kind: 'append-link', file: 'A.md', linktext: 'B' },
			{ kind: 'append-link', file: 'C.md', linktext: 'B' },
		],
	};
}

/** Deletes a database so one test's persisted state cannot leak into another. */
async function deleteDb(name: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const request = indexedDB.deleteDatabase(name);
		request.onsuccess = () => resolve();
		request.onerror = () =>
			reject(request.error instanceof Error ? request.error : new Error(String(request.error)));
	});
}

describe('undoBatch', () => {
	it('restores every file to its exact before-content, marks the batch undone and reports each file', async () => {
		const { fixture, executor, memento, history } = createHarness();
		const beforeA = fixture.content('A.md');
		const beforeC = fixture.content('C.md');
		const executed = await executor.execute(twoFilePlan('batch-undo'));
		expect(executed.ok).toBe(true);
		expect(fixture.content('A.md')).not.toBe(beforeA);

		const undone = await undoBatch('batch-undo', {
			memento,
			vault: fixture.vault,
			history,
			now: () => 43,
		});

		expect(undone.ok).toBe(true);
		if (!undone.ok) return;
		expect(fixture.content('A.md')).toBe(beforeA);
		expect(fixture.content('C.md')).toBe(beforeC);
		expect(undone.value.files.map((file) => file.path).sort()).toEqual(['A.md', 'C.md']);
		expect(undone.value.files.every((file) => file.outcome === 'restored')).toBe(true);
		expect(await memento.load('batch-undo')).toMatchObject({ state: 'undone' });
	});

	it('refuses the whole undo when one file changed after the repair and restores nothing', async () => {
		const { fixture, executor, memento } = createHarness();
		const beforeC = fixture.content('C.md');
		const executed = await executor.execute(twoFilePlan('batch-conflict'));
		expect(executed.ok).toBe(true);
		const edited = '# A\n\nEdited after the repair.\n';
		await fixture.externalModify('A.md', edited);
		const writesBefore = fixture.processCalls();

		const undone = await undoBatch('batch-conflict', { memento, vault: fixture.vault });

		expect(undone.ok).toBe(false);
		if (undone.ok) return;
		if (undone.error.kind !== 'conflict') throw new Error(`expected conflict, got ${undone.error.kind}`);
		expect(fixture.processCalls()).toBe(writesBefore);
		expect(fixture.content('A.md')).toBe(edited);
		expect(fixture.content('C.md')).not.toBe(beforeC);
		expect(await memento.load('batch-conflict')).toMatchObject({ state: 'applied' });
		expect(undone.error.report.files).toEqual(
			expect.arrayContaining([expect.objectContaining({ path: 'A.md', outcome: 'conflict' })]),
		);
	});

	it('re-applies the files it already restored when a later restore fails, so the vault is never mixed', async () => {
		const { fixture, executor, memento } = createHarness();
		const executed = await executor.execute(twoFilePlan('batch-undo-compensate'));
		expect(executed.ok).toBe(true);
		const appliedA = fixture.content('A.md');
		const appliedC = fixture.content('C.md');
		// Undo restores in reverse order: C first (succeeds), then A (fails).
		fixture.failWriteAt(fixture.processCalls() + 2);

		const undone = await undoBatch('batch-undo-compensate', { memento, vault: fixture.vault });

		expect(undone.ok).toBe(false);
		if (undone.ok) return;
		expect(undone.error.kind).toBe('partial');
		if (undone.error.kind !== 'partial') return;
		// The compensating re-apply put C back: the vault is exactly as the repair left it.
		expect(fixture.content('A.md')).toBe(appliedA);
		expect(fixture.content('C.md')).toBe(appliedC);
		expect(undone.error.report.state).toBe('applied');
		expect(undone.error.report.files).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: 'A.md', outcome: 'conflict' }),
				expect.objectContaining({ path: 'C.md', outcome: 'written' }),
			]),
		);
		expect(await memento.load('batch-undo-compensate')).toMatchObject({ state: 'applied' });
	});

	it('persists a partial state when the compensating re-apply also fails', async () => {
		const { fixture, executor, memento } = createHarness();
		const executed = await executor.execute(twoFilePlan('batch-undo-mixed'));
		expect(executed.ok).toBe(true);
		// C's restore succeeds, A's restore fails, then an external edit makes C's re-apply fail.
		fixture.failWriteAt(fixture.processCalls() + 2);
		fixture.beforeWrite(fixture.processCalls() + 3, () =>
			fixture.externalModify('C.md', '# C edited mid-undo\n'),
		);

		const undone = await undoBatch('batch-undo-mixed', { memento, vault: fixture.vault });

		expect(undone.ok).toBe(false);
		if (undone.ok) return;
		expect(undone.error.kind).toBe('partial');
		if (undone.error.kind !== 'partial') return;
		expect(undone.error.report.state).toBe('partial');
		expect(fixture.content('C.md')).toBe('# C edited mid-undo\n');
		expect(await memento.load('batch-undo-mixed')).toMatchObject({ state: 'partial' });
	});

	it('explains a second undo and writes nothing', async () => {
		const { fixture, executor, memento } = createHarness();
		const executed = await executor.execute(twoFilePlan('batch-twice'));
		expect(executed.ok).toBe(true);
		const first = await undoBatch('batch-twice', { memento, vault: fixture.vault });
		expect(first.ok).toBe(true);
		const calls = fixture.processCalls();

		const second = await undoBatch('batch-twice', { memento, vault: fixture.vault });

		expect(second.ok).toBe(false);
		if (second.ok) return;
		expect(second.error.kind).toBe('already_undone');
		expect(fixture.processCalls()).toBe(calls);
	});

	it('returns a typed refusal when the store dropped a corrupt record', async () => {
		const name = 'sgh-test-undo-corrupt';
		await deleteDb(name);
		const store = await openRepairDb(name);
		if (store === null) throw new Error('expected the repair store to open');
		try {
			const raw = await openDB<RepairDb>(name, REPAIR_SCHEMA_VERSION);
			await raw.put('batches', { batchId: 'bad', state: 'nope' } as unknown as MementoBatch);
			raw.close();
			const fixture = createRepairVault();

			const undone = await undoBatch('bad', { memento: store, vault: fixture.vault });

			expect(undone.ok).toBe(false);
			if (undone.ok) return;
			expect(undone.error.kind).toBe('not_applied');
			expect(store.dropped).toContain('bad');
			expect(fixture.processCalls()).toBe(0);
		} finally {
			store.close();
			await deleteDb(name);
		}
	});
});

describe('executor queue ownership', () => {
	it('enters the repair queue exactly once for undo and never for undoBatch itself', async () => {
		const queue = new CountingQueue();
		const { fixture, executor, memento } = createHarness({ queue });
		const executed = await executor.execute(twoFilePlan('batch-count'));
		expect(executed.ok).toBe(true);
		const afterExecute = queue.runs;

		const undone = await executor.undo('batch-count');
		expect(undone.ok).toBe(true);
		expect(queue.runs).toBe(afterExecute + 1);

		const direct = await undoBatch('batch-count', { memento, vault: fixture.vault });
		expect(direct.ok).toBe(false);
		expect(queue.runs).toBe(afterExecute + 1);
	});

	it('waits for a running execute before undoing', async () => {
		const { fixture, executor } = createHarness();
		const first = await executor.execute(twoFilePlan('batch-earlier'));
		expect(first.ok).toBe(true);
		const release = fixture.pauseWrites();
		try {
			const executing = executor.execute({
				id: 'plan-running',
				batchId: 'batch-running',
				reason: { suggestionKind: 'add-reciprocal' },
				steps: [{ kind: 'append-link', file: 'B.md', linktext: 'C' }],
			});
			const undoing = executor.undo('batch-earlier');
			await vi.waitFor(() => expect(fixture.writeLog().slice(-1)).toEqual(['start:B.md']));

			release();
			const [executed, undone] = await Promise.all([executing, undoing]);

			expect(executed.ok).toBe(true);
			expect(undone.ok).toBe(true);
			expect(fixture.writeLog()).toEqual([
				'start:A.md',
				'end:A.md',
				'start:C.md',
				'end:C.md',
				'start:B.md',
				'end:B.md',
				'start:C.md',
				'end:C.md',
				'start:A.md',
				'end:A.md',
			]);
		} finally {
			release();
		}
	});

	it('enters the queue exactly once for recover', async () => {
		const queue = new CountingQueue();
		const { executor } = createHarness({ queue });

		const recovered = await executor.recover();

		expect(recovered.ok).toBe(true);
		expect(queue.runs).toBe(1);
	});
});

describe('executor.recover', () => {
	it('classifies a crash-prepared batch: applied stays, untouched keeps before, conflict is reported', async () => {
		const { fixture, executor, memento } = createHarness();
		const beforeA = fixture.content('A.md');
		const beforeB = fixture.content('B.md');
		const beforeC = fixture.content('C.md');
		const afterA = appendManagedLink(beforeA, 'B');
		const afterB = appendManagedLink(beforeB, 'A');
		const afterC = appendManagedLink(beforeC, 'B');
		await memento.prepare({
			batchId: 'batch-crash',
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			createdAt: 1,
			lastAccessedAt: 1,
			state: 'prepared',
			reason: { suggestionKind: 'add-reciprocal' },
			files: [
				mementoFileFor('A.md', beforeA, afterA),
				mementoFileFor('B.md', beforeB, afterB),
				mementoFileFor('C.md', beforeC, afterC),
			],
		});
		// The crash landed after A was written; C was untouched; the user edited B meanwhile.
		await fixture.externalModify('A.md', afterA);
		const userEdit = '# B\n\nEdited after the crash.\n';
		await fixture.externalModify('B.md', userEdit);

		const recovered = await executor.recover();

		expect(recovered.ok).toBe(true);
		if (!recovered.ok) return;
		const report = recovered.value.find((entry) => entry.batchId === 'batch-crash');
		expect(report?.state).toBe('partial');
		expect(fixture.content('A.md')).toBe(afterA);
		expect(fixture.content('B.md')).toBe(userEdit);
		expect(fixture.content('C.md')).toBe(beforeC);
		expect(await memento.load('batch-crash')).toMatchObject({ state: 'partial' });
		expect(report?.files).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: 'A.md', outcome: 'written' }),
				expect.objectContaining({ path: 'B.md', outcome: 'conflict' }),
				expect.objectContaining({ path: 'C.md', outcome: 'already-restored' }),
			]),
		);
	});

	it('marks an all-applied prepared batch applied without writing', async () => {
		const { fixture, executor, memento } = createHarness();
		const before = fixture.content('A.md');
		const after = appendManagedLink(before, 'B');
		await memento.prepare({
			batchId: 'batch-all-applied',
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			createdAt: 1,
			lastAccessedAt: 1,
			state: 'prepared',
			reason: { suggestionKind: 'add-reciprocal' },
			files: [mementoFileFor('A.md', before, after)],
		});
		await fixture.externalModify('A.md', after);
		const calls = fixture.processCalls();

		const recovered = await executor.recover();

		expect(recovered.ok).toBe(true);
		if (!recovered.ok) return;
		expect(recovered.value[0]).toMatchObject({ batchId: 'batch-all-applied', state: 'applied' });
		expect(await memento.load('batch-all-applied')).toMatchObject({ state: 'applied' });
		expect(fixture.processCalls()).toBe(calls);
	});

	it('marks an untouched prepared batch rolled back without writing', async () => {
		const { fixture, executor, memento } = createHarness();
		const before = fixture.content('A.md');
		await memento.prepare({
			batchId: 'batch-untouched',
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			createdAt: 1,
			lastAccessedAt: 1,
			state: 'prepared',
			reason: { suggestionKind: 'add-reciprocal' },
			files: [mementoFileFor('A.md', before, appendManagedLink(before, 'B'))],
		});
		const calls = fixture.processCalls();

		const recovered = await executor.recover();

		expect(recovered.ok).toBe(true);
		if (!recovered.ok) return;
		expect(recovered.value[0]).toMatchObject({ batchId: 'batch-untouched', state: 'rolled-back' });
		expect(await memento.load('batch-untouched')).toMatchObject({ state: 'rolled-back' });
		expect(fixture.processCalls()).toBe(calls);
	});

	it('keeps an applied file, leaves an untouched file at before and reports partial', async () => {
		const { fixture, executor, memento } = createHarness();
		const beforeA = fixture.content('A.md');
		const afterA = appendManagedLink(beforeA, 'B');
		const beforeC = fixture.content('C.md');
		await memento.prepare({
			batchId: 'batch-mixed',
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			createdAt: 1,
			lastAccessedAt: 1,
			state: 'prepared',
			reason: { suggestionKind: 'add-reciprocal' },
			files: [
				mementoFileFor('A.md', beforeA, afterA),
				mementoFileFor('C.md', beforeC, appendManagedLink(beforeC, 'B')),
			],
		});
		await fixture.externalModify('A.md', afterA);

		const recovered = await executor.recover();

		expect(recovered.ok).toBe(true);
		if (!recovered.ok) return;
		expect(recovered.value[0]?.state).toBe('partial');
		expect(fixture.content('A.md')).toBe(afterA);
		expect(fixture.content('C.md')).toBe(beforeC);
	});

	it('undoes a crash-partial batch: applied files roll back, untouched ones already match', async () => {
		const { fixture, executor, memento } = createHarness();
		const beforeA = fixture.content('A.md');
		const afterA = appendManagedLink(beforeA, 'B');
		const beforeC = fixture.content('C.md');
		await memento.prepare({
			batchId: 'batch-partial-undo',
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			createdAt: 1,
			lastAccessedAt: 1,
			state: 'prepared',
			reason: { suggestionKind: 'add-reciprocal' },
			files: [
				mementoFileFor('A.md', beforeA, afterA),
				mementoFileFor('C.md', beforeC, appendManagedLink(beforeC, 'B')),
			],
		});
		// The crash landed after A was written; C was untouched.
		await fixture.externalModify('A.md', afterA);
		expect((await executor.recover()).ok).toBe(true);
		expect(await memento.load('batch-partial-undo')).toMatchObject({ state: 'partial' });

		const undone = await undoBatch('batch-partial-undo', { memento, vault: fixture.vault });

		expect(undone.ok).toBe(true);
		if (!undone.ok) return;
		expect(fixture.content('A.md')).toBe(beforeA);
		expect(fixture.content('C.md')).toBe(beforeC);
		expect(undone.value.files).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: 'A.md', outcome: 'restored' }),
				expect.objectContaining({ path: 'C.md', outcome: 'already-restored' }),
			]),
		);
		expect(await memento.load('batch-partial-undo')).toMatchObject({ state: 'undone' });
	});
});
