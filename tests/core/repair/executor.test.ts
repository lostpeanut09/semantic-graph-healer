import { describe, expect, it, vi } from 'vitest';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { LruCache } from '../../../src/infra/lruCache';
import { InlineGraphRunner } from '../../../src/core/index/inlineGraphRunner';
import { VaultIndexService } from '../../../src/core/index/vaultIndexService';
import { fnv1aHex } from '../../../src/model/hash';
import { err } from '../../../src/model/errors';
import type { TypedEdge } from '../../../src/model/graph';
import { RepairExecutor } from '../../../src/core/repair/executor';
import { WriteGuard } from '../../../src/core/repair/undo';
import { planForSuggestion } from '../../../src/core/repair/planner';
import {
	MEMENTO_SCHEMA_VERSION,
	appendManagedLink,
	type BatchReport,
	type HistoryEntry,
	type HistoryPort,
	type MementoBatch,
	type MementoPort,
	type RepairPlan,
	type RepairVault,
} from '../../../src/core/repair/repairPlan';
import { createRepairVault, type RepairVaultFixture } from '../../fixtures/repairVault';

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

/** A journal whose one transition rejects, like an IndexedDB failure. */
class FailingMemento extends MemoryMemento {
	constructor(private readonly failing: 'markApplied' | 'markRolledBack' | 'markUndone') {
		super();
	}

	override async markApplied(batchId: string): Promise<void> {
		if (this.failing === 'markApplied') throw new Error('journal unavailable');
		return super.markApplied(batchId);
	}

	override async markRolledBack(batchId: string, report: BatchReport): Promise<void> {
		if (this.failing === 'markRolledBack') throw new Error('journal unavailable');
		return super.markRolledBack(batchId, report);
	}

	override async markUndone(batchId: string): Promise<void> {
		if (this.failing === 'markUndone') throw new Error('journal unavailable');
		return super.markUndone(batchId);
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

function createHarness(options: { guard?: WriteGuard; memento?: MemoryMemento } = {}) {
	const fixture = createRepairVault();
	const queue = new SerialQueue();
	const memento = options.memento ?? new MemoryMemento();
	const history = new MemoryHistory();
	const executor = new RepairExecutor({
		queue,
		memento,
		history,
		vault: fixture.vault,
		now: () => 42,
		...(options.guard === undefined ? {} : { guard: options.guard }),
	});
	return { fixture, queue, memento, history, executor };
}

describe('executor busy state', () => {
	it('is idle before any batch runs', () => {
		const { executor } = createHarness();
		expect(executor.isBusy()).toBe(false);
	});
});

/** Fails the test instead of hanging forever when a lock is nested. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: number | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<T>((_, reject) => {
				timer = window.setTimeout(
					() => reject(new Error(`timed out after ${ms}ms - a lock was nested`)),
					ms,
				);
			}),
		]);
	} finally {
		if (timer !== undefined) window.clearTimeout(timer);
	}
}

/**
 * The batch invariant after any failure: every file is exactly its before image,
 * exactly its after image, or reported conflict - and `applied` implies every file
 * equals its after image.
 */
function assertBatchInvariant(input: {
	fixture: RepairVaultFixture;
	report: BatchReport;
	before: Readonly<Record<string, string>>;
	after: Readonly<Record<string, string>>;
}): void {
	for (const file of input.report.files) {
		if (file.outcome === 'conflict') continue;
		expect([input.before[file.path], input.after[file.path]]).toContain(
			input.fixture.content(file.path),
		);
	}
	if (input.report.state === 'applied') {
		for (const file of input.report.files) {
			expect(input.fixture.content(file.path)).toBe(input.after[file.path]);
		}
	}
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
	it('turns an add-reciprocal suggestion into one append-link step', async () => {
		const result = await planForSuggestion({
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

	it('rejects an unknown suggestion kind with a typed error', async () => {
		const result = await planForSuggestion({ kind: 'split-moc', payload: {} });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error).toMatchObject({
			kind: 'unknown_suggestion',
			suggestionKind: 'split-moc',
		});
	});

	it('rejects a malformed payload instead of throwing', async () => {
		const result = await planForSuggestion({ kind: 'add-reciprocal', payload: { from: 42 } });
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
			const planned = await planForSuggestion({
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
			let mtimeAfterEdit = 0;
			fixture.beforeWrite(1, async () => {
				await fixture.externalModify('A.md', external);
				mtimeAfterEdit = fixture.mtime('A.md');
			});

			const result = await executor.execute(appendPlan('A.md', 'B', 'batch-external'));

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error).toMatchObject({ kind: 'pre_state_mismatch', path: 'A.md' });
			expect(fixture.content('A.md')).toBe(external);
			// The callback threw before returning data: no write, no mtime bump (07-RESEARCH Pitfall 6).
			expect(fixture.mtime('A.md')).toBe(mtimeAfterEdit);
			expect(fixture.writeLog()).toEqual(['start:A.md']);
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

		it('folds steps targeting one path into one journal entry and one write', async () => {
			const { fixture, executor, memento } = createHarness();
			const plan: RepairPlan = {
				id: 'plan-duplicate',
				batchId: 'batch-duplicate',
				reason: { suggestionKind: 'add-reciprocal' },
				steps: [
					{ kind: 'append-link', file: 'A.md', linktext: 'B' },
					{ kind: 'append-link', file: 'A.md', linktext: 'C' },
				],
			};

			const result = await executor.execute(plan);

			expect(result.ok).toBe(true);
			expect(fixture.processCalls()).toBe(1);
			expect(fixture.content('A.md')).toContain('%% sgh:repair %% [[B]]');
			expect(fixture.content('A.md')).toContain('%% sgh:repair %% [[C]]');
			expect((await memento.load('batch-duplicate'))?.files).toHaveLength(1);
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

		it('rejects a nested execute started inside the write callback window with writer_busy', async () => {
			const guard = new WriteGuard();
			const { fixture, executor } = createHarness({ guard });

			const nested = guard.run(() => executor.execute(appendPlan('C.md', 'B', 'batch-nested')));
			const result = await nested;

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error).toMatchObject({ kind: 'writer_busy' });
			expect(fixture.processCalls()).toBe(0);
		});

		it('re-fetches each file per step and aborts with a typed not_found when it vanished', async () => {
			const { fixture, executor, memento } = createHarness();
			const beforeA = fixture.content('A.md');
			fixture.beforeWrite(1, async () => {
				await fixture.externalDelete('C.md');
			});
			const plan: RepairPlan = {
				id: 'plan-vanish',
				batchId: 'batch-vanish',
				reason: { suggestionKind: 'add-reciprocal' },
				steps: [
					{ kind: 'append-link', file: 'A.md', linktext: 'B' },
					{ kind: 'append-link', file: 'C.md', linktext: 'B' },
				],
			};

			const result = await executor.execute(plan);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error).toMatchObject({ kind: 'not_found', path: 'C.md' });
			expect(fixture.content('A.md')).toBe(beforeA);
			expect(await memento.load('batch-vanish')).toMatchObject({ state: 'rolled-back' });
		});

		it('restores steps 1..k-1 byte-exactly and keeps the invariant when step k fails', async () => {
			const { fixture, executor, memento } = createHarness();
			const before = { 'A.md': fixture.content('A.md'), 'C.md': fixture.content('C.md'), 'B.md': fixture.content('B.md') };
			const after = {
				'A.md': appendManagedLink(before['A.md'], 'B'),
				'C.md': appendManagedLink(before['C.md'], 'B'),
				'B.md': appendManagedLink(before['B.md'], 'A'),
			};
			fixture.failWriteAt(2);
			const plan: RepairPlan = {
				id: 'plan-three',
				batchId: 'batch-three',
				reason: { suggestionKind: 'add-reciprocal' },
				steps: [
					{ kind: 'append-link', file: 'A.md', linktext: 'B' },
					{ kind: 'append-link', file: 'C.md', linktext: 'B' },
					{ kind: 'append-link', file: 'B.md', linktext: 'A' },
				],
			};

			const result = await executor.execute(plan);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(fixture.content('A.md')).toBe(before['A.md']);
			expect(fixture.content('C.md')).toBe(before['C.md']);
			expect(fixture.content('B.md')).toBe(before['B.md']);
			const stored = await memento.load('batch-three');
			expect(stored).toMatchObject({ state: 'rolled-back' });
			const report = memento.reports.get('batch-three');
			expect(report?.files.map((file) => file.path).sort()).toEqual(['A.md', 'B.md', 'C.md']);
			if (report === undefined) return;
			assertBatchInvariant({ fixture, report, before, after });
		});

		it('rolls back a file whose write landed but whose post-check disagreed', async () => {
			const fixture = createRepairVault();
			const plan = appendPlan('A.md', 'B', 'batch-post-write');
			const before = fixture.content('A.md');
			let calls = 0;
			// A vault adapter that reports content other than what its callback produced:
			// the write landed, so the step must still be rolled back, not called unwritten.
			const lyingVault: RepairVault = {
				getFile: (path) => fixture.vault.getFile(path),
				read: (path) => fixture.vault.read(path),
				create: (path, data) => fixture.vault.create(path, data),
				deleteFile: (path) => fixture.vault.deleteFile(path),
				process: async (path, fn) => {
					calls += 1;
					const result = await fixture.vault.process(path, fn);
					return calls === 1 ? `${result}extra` : result;
				},
			};
			const memento = new MemoryMemento();
			const executor = new RepairExecutor({
				queue: new SerialQueue(),
				memento,
				history: new MemoryHistory(),
				vault: lyingVault,
				now: () => 42,
			});

			const result = await executor.execute(plan);

			expect(result.ok).toBe(false);
			expect(fixture.content('A.md')).toBe(before);
			expect(await memento.load('batch-post-write')).toMatchObject({ state: 'rolled-back' });
		});
	});

	describe('lock ownership', () => {
		it('runs an index exclusive section and a repair concurrently without deadlocking', async () => {
			const { fixture, executor } = createHarness();
			const index = new VaultIndexService({
				source: {
					get dirtyPaths() {
						return new Set<string>();
					},
					edgesForPath: (path) => err({ kind: 'not_found', path }),
					factsForPath: (path) => err({ kind: 'not_found', path }),
					drainDirtyPaths: () => [],
				},
				store: null,
				runner: new InlineGraphRunner(),
				cache: new LruCache<string, TypedEdge[]>({
					maxEntries: 4,
					maxBytes: 1024,
					sizeOf: () => 1,
				}),
				queue: new SerialQueue(),
				files: () => [],
				thresholds: { workerThreshold: 10, maxBatchSize: 10, persistIndex: false },
			});

			const exclusive = index.runExclusive(async () => {
				await Promise.resolve();
				return 'index' as const;
			});
			const repair = executor.execute(appendPlan('A.md', 'B', 'batch-lock'));
			const [indexed, repaired] = await withTimeout(Promise.all([exclusive, repair]), 2000);

			expect(indexed).toBe('index');
			expect(repaired.ok).toBe(true);
			expect(fixture.content('A.md')).toContain('[[B]]');
		});
	});

	describe('undo', () => {
		it('restores the pre-image byte-for-byte, then explains a second undo without writing', async () => {
			const { fixture, executor, memento } = createHarness();
			const before = fixture.content('A.md');
			const planned = await planForSuggestion({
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
			const planned = await planForSuggestion({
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

		it('rejects a nested undo started inside the write callback window with writer_busy', async () => {
			const guard = new WriteGuard();
			const { fixture, executor } = createHarness({ guard });
			const plan = appendPlan('A.md', 'B', 'batch-nested-undo');
			const executed = await executor.execute(plan);
			expect(executed.ok).toBe(true);
			const afterRepair = fixture.content('A.md');

			const nested = guard.run(() => executor.undo(plan.batchId));
			const result = await nested;

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error).toMatchObject({ kind: 'writer_busy' });
			expect(fixture.content('A.md')).toBe(afterRepair);
		});
	});

	describe('journal transition failures', () => {
		it('returns a typed journal error carrying the true applied outcome', async () => {
			const memento = new FailingMemento('markApplied');
			const { fixture, executor, history } = createHarness({ memento });
			const plan = appendPlan('A.md', 'B', 'batch-journal-applied');
			const before = fixture.content('A.md');

			const result = await executor.execute(plan);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.kind).toBe('journal');
			if (result.error.kind !== 'journal') return;
			expect(result.error.report.state).toBe('applied');
			// The vault write really happened and the history records it.
			expect(fixture.content('A.md')).not.toBe(before);
			expect(history.entries[0]).toMatchObject({ batchId: 'batch-journal-applied', state: 'applied' });
		});

		it('still returns the original typed error when the rollback transition fails', async () => {
			const memento = new FailingMemento('markRolledBack');
			const { fixture, executor, history } = createHarness({ memento });
			const plan = appendPlan('A.md', 'B', 'batch-journal-rollback');
			fixture.failWriteAt(1);

			const result = await executor.execute(plan);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			// Not a journal error: the vault outcome (a failed write) is the primary truth.
			expect(result.error.kind).toBe('vault');
			expect(history.entries[0]?.state).toBe('rolled-back');
		});

		it('returns a typed journal error carrying the true undone outcome', async () => {
			const memento = new FailingMemento('markUndone');
			const { fixture, executor, history } = createHarness({ memento });
			const plan = appendPlan('A.md', 'B', 'batch-journal-undone');
			const before = fixture.content('A.md');
			expect((await executor.execute(plan)).ok).toBe(true);

			const undone = await executor.undo('batch-journal-undone');

			expect(undone.ok).toBe(false);
			if (undone.ok) return;
			expect(undone.error.kind).toBe('journal');
			if (undone.error.kind !== 'journal') return;
			expect(undone.error.report.state).toBe('undone');
			expect(fixture.content('A.md')).toBe(before);
			expect(history.entries[history.entries.length - 1]).toMatchObject({ batchId: 'batch-journal-undone', state: 'undone' });
		});
	});
});
