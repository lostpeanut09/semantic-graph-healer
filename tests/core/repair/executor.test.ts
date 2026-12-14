import { describe, expect, it, vi } from 'vitest';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { fnv1aHex } from '../../../src/model/hash';
import { RepairExecutor } from '../../../src/core/repair/executor';
import {
	MEMENTO_SCHEMA_VERSION,
	planForSuggestion,
	type BatchReport,
	type HistoryEntry,
	type HistoryPort,
	type MementoBatch,
	type MementoPort,
	type RepairPlan,
} from '../../../src/core/repair/repairPlan';
import { createRepairVault } from '../../fixtures/repairVault';

/** In-memory journal implementing the port; the durable store is a later plan. */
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

function createHarness() {
	const fixture = createRepairVault();
	const queue = new SerialQueue();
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

/** Hand-built plan for the multi-step cases the single-step planner cannot produce. */
function appendPlan(file: string, linktext: string, batchId: string): RepairPlan {
	return {
		id: `plan-${batchId}`,
		batchId,
		reason: { suggestionKind: 'add-reciprocal' },
		steps: [{ kind: 'append-link', file, linktext }],
	};
}

describe('planForSuggestion', () => {
	it('turns an add-reciprocal suggestion into one append-link step', () => {
		const result = planForSuggestion({
			kind: 'add-reciprocal',
			payload: { from: 'A.md', to: 'B.md' },
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.id).not.toBe('');
		expect(result.value.batchId).not.toBe('');
		expect(result.value.reason.suggestionKind).toBe('add-reciprocal');
		expect(result.value.steps).toHaveLength(1);
		expect(result.value.steps[0]).toMatchObject({
			kind: 'append-link',
			file: 'A.md',
			linktext: 'B',
		});
	});

	it('rejects an unknown suggestion kind with a typed error', () => {
		const result = planForSuggestion({ kind: 'split-moc', payload: {} });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error).toMatchObject({
			kind: 'unknown_suggestion',
			suggestionKind: 'split-moc',
		});
	});

	it('rejects a malformed payload instead of throwing', () => {
		const result = planForSuggestion({ kind: 'add-reciprocal', payload: { from: 42 } });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unknown_suggestion');
	});
});

describe('RepairExecutor', () => {
	describe('execute', () => {
		it('appends the reciprocal link, journals the batch applied and records history', async () => {
			const { fixture, executor, memento, history } = createHarness();
			const before = fixture.content('A.md');
			const otherNote = fixture.content('B.md');
			const after = `${before}%% sgh:repair %% [[B]]\n`;
			const planned = planForSuggestion({
				kind: 'add-reciprocal',
				payload: { from: 'A.md', to: 'B.md' },
			});
			expect(planned.ok).toBe(true);
			if (!planned.ok) return;
			const plan = planned.value;

			const result = await executor.execute(plan);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(fixture.content('A.md')).toBe(after);
			expect(fixture.content('B.md')).toBe(otherNote);
			expect(result.value.state).toBe('applied');
			expect(await memento.load(plan.batchId)).toMatchObject({
				batchId: plan.batchId,
				schemaVersion: MEMENTO_SCHEMA_VERSION,
				state: 'applied',
				files: [
					{
						path: 'A.md',
						before,
						after,
						beforeHash: fnv1aHex(before),
						afterHash: fnv1aHex(after),
					},
				],
			});
			expect(history.entries).toHaveLength(1);
			expect(history.entries[0]).toMatchObject({ batchId: plan.batchId, state: 'applied' });
			expect(fixture.writeLog()).toEqual(['start:A.md', 'end:A.md']);
		});

		it('aborts without clobbering an external edit and reports the file rolled back', async () => {
			const { fixture, executor, memento, history } = createHarness();
			const external = '# A\n\nEdited outside the plugin.\n';
			fixture.beforeWrite(1, () => fixture.externalModify('A.md', external));

			const result = await executor.execute(appendPlan('A.md', 'B', 'batch-external'));

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error).toMatchObject({ kind: 'pre_state_mismatch', path: 'A.md' });
			expect(fixture.content('A.md')).toBe(external);
			expect(await memento.load('batch-external')).toMatchObject({ state: 'rolled-back' });
			expect(memento.reports.get('batch-external')?.files).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ path: 'A.md', outcome: 'pre-state-mismatch' }),
				]),
			);
			const last = history.entries[history.entries.length - 1];
			expect(last).toMatchObject({ batchId: 'batch-external', state: 'rolled-back' });
		});

		it('rolls back an earlier step when a later write fails', async () => {
			const { fixture, executor, memento } = createHarness();
			const beforeA = fixture.content('A.md');
			const beforeC = fixture.content('C.md');
			fixture.failWriteAt(2);
			const plan: RepairPlan = {
				id: 'plan-fail',
				batchId: 'batch-fail',
				reason: { suggestionKind: 'add-reciprocal' },
				steps: [
					{ kind: 'append-link', file: 'A.md', linktext: 'B' },
					{ kind: 'append-link', file: 'C.md', linktext: 'B' },
				],
			};

			const result = await executor.execute(plan);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.kind).toBe('vault');
			expect(fixture.content('A.md')).toBe(beforeA);
			expect(fixture.content('C.md')).toBe(beforeC);
			expect(await memento.load('batch-fail')).toMatchObject({ state: 'rolled-back' });
			expect(memento.reports.get('batch-fail')?.files).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ path: 'A.md', outcome: 'rolled-back' }),
					expect.objectContaining({ path: 'C.md', outcome: 'not-written' }),
				]),
			);
		});

		it('reports a rollback conflict as partial instead of applied', async () => {
			const { fixture, executor, memento } = createHarness();
			const duringRollback = '# A\n\nEdited during rollback.\n';
			fixture.failWriteAt(2);
			fixture.beforeWrite(3, () => fixture.externalModify('A.md', duringRollback));
			const plan: RepairPlan = {
				id: 'plan-partial',
				batchId: 'batch-partial',
				reason: { suggestionKind: 'add-reciprocal' },
				steps: [
					{ kind: 'append-link', file: 'A.md', linktext: 'B' },
					{ kind: 'append-link', file: 'C.md', linktext: 'B' },
				],
			};

			const result = await executor.execute(plan);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.kind).toBe('partial');
			expect(fixture.content('A.md')).toBe(duringRollback);
			expect(await memento.load('batch-partial')).toMatchObject({ state: 'partial' });
		});

		it('refuses a plan that targets one path twice before any write', async () => {
			const { fixture, executor } = createHarness();
			const plan: RepairPlan = {
				id: 'plan-duplicate',
				batchId: 'batch-duplicate',
				reason: { suggestionKind: 'add-reciprocal' },
				steps: [
					{ kind: 'append-link', file: 'A.md', linktext: 'B' },
					{ kind: 'append-link', file: 'A.md', linktext: 'C' },
				],
			};

			await expect(executor.execute(plan)).rejects.toThrow(/more than once/);
			expect(fixture.processCalls()).toBe(0);
		});

		it('serializes two batches: the second write starts only after the first ends', async () => {
			const { fixture, executor } = createHarness();
			const release = fixture.pauseWrites();
			try {
				const first = executor.execute(appendPlan('A.md', 'B', 'batch-serial-1'));
				const second = executor.execute(appendPlan('C.md', 'B', 'batch-serial-2'));

				await vi.waitFor(() => expect(fixture.writeLog()).toEqual(['start:A.md']));
				expect(fixture.writeLog()).toEqual(['start:A.md']);

				release();
				const results = await Promise.all([first, second]);
				expect(results.every((result) => result.ok)).toBe(true);
				expect(fixture.writeLog()).toEqual([
					'start:A.md',
					'end:A.md',
					'start:C.md',
					'end:C.md',
				]);
			} finally {
				release();
			}
		});
	});

	describe('undo', () => {
		it('restores the pre-image byte-for-byte, then explains a second undo without writing', async () => {
			const { fixture, executor, memento } = createHarness();
			const before = fixture.content('A.md');
			const planned = planForSuggestion({
				kind: 'add-reciprocal',
				payload: { from: 'A.md', to: 'B.md' },
			});
			expect(planned.ok).toBe(true);
			if (!planned.ok) return;
			const plan = planned.value;
			const executed = await executor.execute(plan);
			expect(executed.ok).toBe(true);
			if (!executed.ok) return;
			expect(fixture.content('A.md')).not.toBe(before);

			const undone = await executor.undo(plan.batchId);

			expect(undone.ok).toBe(true);
			expect(fixture.content('A.md')).toBe(before);
			expect(await memento.load(plan.batchId)).toMatchObject({ state: 'undone' });

			const calls = fixture.processCalls();
			const second = await executor.undo(plan.batchId);
			expect(second.ok).toBe(false);
			if (second.ok) return;
			expect(second.error.kind).toBe('already_undone');
			expect(fixture.content('A.md')).toBe(before);
			expect(fixture.processCalls()).toBe(calls);
		});

		it('refuses the whole undo when a file changed after the repair', async () => {
			const { fixture, executor, memento } = createHarness();
			const planned = planForSuggestion({
				kind: 'add-reciprocal',
				payload: { from: 'A.md', to: 'B.md' },
			});
			expect(planned.ok).toBe(true);
			if (!planned.ok) return;
			const plan = planned.value;
			const executed = await executor.execute(plan);
			expect(executed.ok).toBe(true);
			const edited = '# A\n\nEdited after the repair.\n';
			await fixture.externalModify('A.md', edited);

			const undone = await executor.undo(plan.batchId);

			expect(undone.ok).toBe(false);
			if (undone.ok) return;
			expect(undone.error.kind).toBe('conflict');
			expect(fixture.content('A.md')).toBe(edited);
			expect(await memento.load(plan.batchId)).toMatchObject({ state: 'applied' });
		});
	});
});
