import { describe, expect, it } from 'vitest';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { RepairExecutor } from '../../../src/core/repair/executor';
import {
	MEMENTO_SCHEMA_VERSION,
	mementoBatchSchema,
	type BatchReport,
	type HistoryEntry,
	type HistoryPort,
	type MementoBatch,
	type MementoPort,
	type RepairPlan,
} from '../../../src/core/repair/repairPlan';
import { createRepairVault } from '../../fixtures/repairVault';

/** In-memory journal implementing the port (same shape as the executor suite). */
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

	async markPartial(batchId: string): Promise<void> {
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
	const memento = new MemoryMemento();
	const executor = new RepairExecutor({
		queue: new SerialQueue(),
		memento,
		history: new MemoryHistory(),
		vault: fixture.vault,
		now: () => 42,
	});
	return { fixture, memento, executor };
}

const MOC_PATH = 'MOC - Notes.md';
const MOC_CONTENT = '# MOC - Notes\n\n- [[A]]\n- [[B]]\n';

/** One create-file step for a fresh MOC-shaped note. */
function createPlan(batchId: string, content = MOC_CONTENT): RepairPlan {
	return {
		id: `plan-${batchId}`,
		batchId,
		reason: { suggestionKind: 'create-moc' },
		steps: [{ kind: 'create-file', file: MOC_PATH, content }],
	};
}

describe('create-file execution', () => {
	it('creates via the queue, journals created:true with before:"", and refuses a second identical create without touching the file', async () => {
		const { fixture, memento, executor } = createHarness();

		const first = await executor.execute(createPlan('batch-create-1'));

		expect(first.ok).toBe(true);
		expect(fixture.content(MOC_PATH)).toBe(MOC_CONTENT);
		expect(fixture.createCalls()).toBe(1);
		expect(fixture.writeLog()).toContain(`start:${MOC_PATH}`);
		const stored = await memento.load('batch-create-1');
		expect(stored?.state).toBe('applied');
		expect(stored?.files).toHaveLength(1);
		expect(stored?.files[0]?.path).toBe(MOC_PATH);
		expect(stored?.files[0]?.created).toBe(true);
		expect(stored?.files[0]?.before).toBe('');
		expect(stored?.files[0]?.after).toBe(MOC_CONTENT);

		// A second create at the same path (different content) is a typed
		// conflict refusal, and the existing file survives byte-for-byte.
		const second = await executor.execute(createPlan('batch-create-2', '# impostor\n'));

		expect(second.ok).toBe(false);
		if (!second.ok) {
			expect(second.error.kind).toBe('conflict');
			const files = second.error.kind === 'conflict' ? second.error.report.files : [];
			expect(files).toHaveLength(1);
			expect(files[0]?.path).toBe(MOC_PATH);
			expect(files[0]?.outcome).toBe('conflict');
			expect(typeof files[0]?.message).toBe('string');
		}
		expect(fixture.content(MOC_PATH)).toBe(MOC_CONTENT);
		expect(fixture.createCalls()).toBe(1);
	});

	it('refuses before create when the file appeared externally between plan and execute', async () => {
		const { fixture, executor } = createHarness();
		const plan = createPlan('batch-create-external');
		await fixture.app.vault.create(MOC_PATH, 'external content\n');

		const result = await executor.execute(plan);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('conflict');
		expect(fixture.content(MOC_PATH)).toBe('external content\n');
		// The inside-queue existence check fired: vault.create was never reached.
		expect(fixture.createCalls()).toBe(0);
	});

	it('parses a legacy memento record without the created field (absent = false)', () => {
		const legacy = {
			batchId: 'batch-legacy',
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			createdAt: 1,
			lastAccessedAt: 1,
			state: 'applied',
			reason: { suggestionKind: 'add-reciprocal' },
			files: [
				{ path: 'A.md', before: 'b', after: 'a', beforeHash: 'h1', afterHash: 'h2' },
			],
		};

		const parsed = mementoBatchSchema.parse(legacy);

		expect(parsed.files[0]?.created).toBeUndefined();
		const withCreated = mementoBatchSchema.parse({
			...legacy,
			files: [{ ...legacy.files[0], path: MOC_PATH, created: true }],
		});
		expect(withCreated.files[0]?.created).toBe(true);
	});

	it('applies a create-file plus an append-link to the new note in one batch', async () => {
		const { fixture, memento, executor } = createHarness();
		const beforeA = fixture.content('A.md');
		const plan: RepairPlan = {
			id: 'plan-batch-mixed',
			batchId: 'batch-mixed',
			reason: { suggestionKind: 'create-moc' },
			steps: [
				{ kind: 'create-file', file: MOC_PATH, content: MOC_CONTENT },
				{ kind: 'append-link', file: 'A.md', linktext: 'MOC - Notes' },
			],
		};

		const result = await executor.execute(plan);

		expect(result.ok).toBe(true);
		expect(fixture.content(MOC_PATH)).toBe(MOC_CONTENT);
		expect(fixture.content('A.md')).toContain('[[MOC - Notes]]');
		expect(fixture.content('A.md')).not.toBe(beforeA);
		const stored = await memento.load('batch-mixed');
		expect(stored?.files).toHaveLength(2);
		expect(stored?.files.find((file) => file.path === MOC_PATH)?.created).toBe(true);
		expect(stored?.files.find((file) => file.path === 'A.md')?.created).toBeUndefined();
	});
});

describe('created-file undo and rollback', () => {
	it('same-batch undo deletes the created MOC and restores the child link byte-for-byte', async () => {
		const { fixture, executor } = createHarness();
		const beforeA = fixture.content('A.md');
		const plan: RepairPlan = {
			id: 'plan-batch-undo-mixed',
			batchId: 'batch-undo-mixed',
			reason: { suggestionKind: 'create-moc' },
			steps: [
				{ kind: 'create-file', file: MOC_PATH, content: MOC_CONTENT },
				{ kind: 'append-link', file: 'A.md', linktext: 'MOC - Notes' },
			],
		};
		await executor.execute(plan);
		expect(fixture.content('A.md')).not.toBe(beforeA);

		const undone = await executor.undo('batch-undo-mixed');

		expect(undone.ok).toBe(true);
		expect(fixture.vault.getFile(MOC_PATH)).toBeNull();
		expect(fixture.content('A.md')).toBe(beforeA);
	});

	it('undo re-checks created bytes before deleting: an edit landing after classify survives', async () => {
		const { fixture, executor } = createHarness();
		const plan: RepairPlan = {
			id: 'plan-undo-recheck',
			batchId: 'batch-undo-recheck',
			reason: { suggestionKind: 'create-moc' },
			steps: [
				{ kind: 'create-file', file: MOC_PATH, content: MOC_CONTENT },
				{ kind: 'append-link', file: 'A.md', linktext: 'MOC - Notes' },
			],
		};
		await executor.execute(plan);
		const appliedA = fixture.content('A.md');
		const edited = `${MOC_CONTENT}user edit\n`;
		// Undo restores A first; land the edit on the MOC before that write,
		// i.e. after classification but before the created file's deletion.
		fixture.beforeWrite(fixture.processCalls() + 1, async () => {
			await fixture.externalModify(MOC_PATH, edited);
		});
		const undone = await executor.undo('batch-undo-recheck');
		expect(undone.ok).toBe(false);
		expect(fixture.content(MOC_PATH)).toBe(edited);
		// The already-restored sibling is compensated back to its applied bytes.
		expect(fixture.content('A.md')).toBe(appliedA);
	});

	it('undo deletes a still-byte-equal created file; a second undo explains itself and writes nothing', async () => {
		const { fixture, executor } = createHarness();
		await executor.execute(createPlan('batch-undo-create'));
		expect(fixture.content(MOC_PATH)).toBe(MOC_CONTENT);

		const undone = await executor.undo('batch-undo-create');

		expect(undone.ok).toBe(true);
		if (undone.ok) {
			expect(undone.value.state).toBe('undone');
			expect(undone.value.files).toEqual([{ path: MOC_PATH, outcome: 'restored' }]);
		}
		expect(fixture.vault.getFile(MOC_PATH)).toBeNull();
		expect(fixture.deleteCalls()).toBe(1);

		const calls = fixture.processCalls();
		const second = await executor.undo('batch-undo-create');
		expect(second.ok).toBe(false);
		if (!second.ok) expect(second.error.kind).toBe('already_undone');
		expect(fixture.processCalls()).toBe(calls);
		expect(fixture.deleteCalls()).toBe(1);
	});

	it('treats an externally deleted created file as already-restored on undo', async () => {
		const { fixture, executor } = createHarness();
		await executor.execute(createPlan('batch-undo-absent'));
		await fixture.externalDelete(MOC_PATH);

		const undone = await executor.undo('batch-undo-absent');

		expect(undone.ok).toBe(true);
		if (undone.ok) {
			expect(undone.value.files).toEqual([
				{ path: MOC_PATH, outcome: 'already-restored' },
			]);
		}
		expect(fixture.deleteCalls()).toBe(0);
	});

	it('refuses undo when the user edited the created file: edited bytes survive and nothing else is restored', async () => {
		const { fixture, memento, executor } = createHarness();
		const plan: RepairPlan = {
			id: 'plan-batch-undo-edited',
			batchId: 'batch-undo-edited',
			reason: { suggestionKind: 'create-moc' },
			steps: [
				{ kind: 'create-file', file: MOC_PATH, content: MOC_CONTENT },
				{ kind: 'append-link', file: 'A.md', linktext: 'MOC - Notes' },
			],
		};
		await executor.execute(plan);
		const afterA = fixture.content('A.md');
		const edited = `${MOC_CONTENT}user wrote this after creation\n`;
		await fixture.externalModify(MOC_PATH, edited);

		const result = await executor.undo('batch-undo-edited');

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe('conflict');
			if (result.error.kind === 'conflict') {
				expect(result.error.report.files).toContainEqual({
					path: MOC_PATH,
					outcome: 'conflict',
				});
				expect(result.error.report.files).toContainEqual({
					path: 'A.md',
					outcome: 'not-written',
				});
			}
		}
		// The user-edited MOC is intact byte-for-byte, the child link was NOT
		// selectively restored (all-or-none), and the batch stays applied.
		expect(fixture.content(MOC_PATH)).toBe(edited);
		expect(fixture.content('A.md')).toBe(afterA);
		expect(fixture.deleteCalls()).toBe(0);
		expect((await memento.load('batch-undo-edited'))?.state).toBe('applied');
	});

	it('rollback deletes an earlier created file when a later write fails', async () => {
		const { fixture, memento, executor } = createHarness();
		const beforeB = fixture.content('B.md');
		const plan: RepairPlan = {
			id: 'plan-batch-rollback-create',
			batchId: 'batch-rollback-create',
			reason: { suggestionKind: 'create-moc' },
			steps: [
				{ kind: 'create-file', file: MOC_PATH, content: MOC_CONTENT },
				{ kind: 'append-link', file: 'B.md', linktext: 'MOC - Notes' },
			],
		};
		// Unified write sequence: create is call 1, the B process is call 2.
		fixture.failWriteAt(2);

		const result = await executor.execute(plan);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe('vault');
			if (result.error.kind === 'vault') {
				expect(result.error.report?.state).toBe('rolled-back');
				expect(result.error.report?.files).toContainEqual({
					path: MOC_PATH,
					outcome: 'rolled-back',
				});
			}
		}
		expect(fixture.vault.getFile(MOC_PATH)).toBeNull();
		expect(fixture.deleteCalls()).toBe(1);
		expect(fixture.content('B.md')).toBe(beforeB);
		expect((await memento.load('batch-rollback-create'))?.state).toBe('rolled-back');
	});

	it('rollback refuses to delete a created file the user edited mid-batch and reports partial', async () => {
		const { fixture, memento, executor } = createHarness();
		const edited = `${MOC_CONTENT}edited during the batch\n`;
		const plan: RepairPlan = {
			id: 'plan-batch-rollback-edited',
			batchId: 'batch-rollback-edited',
			reason: { suggestionKind: 'create-moc' },
			steps: [
				{ kind: 'create-file', file: MOC_PATH, content: MOC_CONTENT },
				{ kind: 'append-link', file: 'B.md', linktext: 'MOC - Notes' },
			],
		};
		// Before the B write: a concurrent editor changes B (pre-state mismatch,
		// so the batch aborts) and edits the just-created MOC.
		fixture.beforeWrite(2, async () => {
			await fixture.externalModify('B.md', '# B\n\nconcurrent edit\n');
			await fixture.externalModify(MOC_PATH, edited);
		});

		const result = await executor.execute(plan);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe('partial');
			if (result.error.kind === 'partial') {
				expect(result.error.report.state).toBe('partial');
				const conflicted = result.error.report.files.find(
					(file) => file.path === MOC_PATH,
				);
				expect(conflicted?.outcome).toBe('conflict');
				expect(typeof conflicted?.message).toBe('string');
			}
		}
		// Edited content is never deleted; the batch is honestly partial.
		expect(fixture.content(MOC_PATH)).toBe(edited);
		expect(fixture.deleteCalls()).toBe(0);
		expect((await memento.load('batch-rollback-edited'))?.state).toBe('partial');
	});

	it('recovery classifies a prepared created file by presence and bytes', async () => {
		const { fixture, memento, executor } = createHarness();
		const { mementoFileFor } = await import('../../../src/core/repair/repairPlan');
		const beforeA = fixture.content('A.md');
		const afterA = `${beforeA}%% sgh:repair %% [[MOC - Notes]]\n`;
		// Crash after both writes landed but before markApplied.
		await fixture.app.vault.create(MOC_PATH, MOC_CONTENT);
		await fixture.externalModify('A.md', afterA);
		await memento.prepare({
			batchId: 'batch-recover-created',
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			createdAt: 1,
			lastAccessedAt: 1,
			state: 'prepared',
			reason: { suggestionKind: 'create-moc' },
			files: [
				mementoFileFor(MOC_PATH, '', MOC_CONTENT, { created: true }),
				mementoFileFor('A.md', beforeA, afterA),
			],
		});

		const recovered = await executor.recover();

		expect(recovered.ok).toBe(true);
		if (recovered.ok) {
			expect(recovered.value).toHaveLength(1);
			expect(recovered.value[0]?.state).toBe('applied');
		}
		expect((await memento.load('batch-recover-created'))?.state).toBe('applied');
	});

	it('recovery treats an absent created file as not-applied', async () => {
		const { fixture, memento, executor } = createHarness();
		const { mementoFileFor } = await import('../../../src/core/repair/repairPlan');
		await memento.prepare({
			batchId: 'batch-recover-absent',
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			createdAt: 1,
			lastAccessedAt: 1,
			state: 'prepared',
			reason: { suggestionKind: 'create-moc' },
			files: [mementoFileFor(MOC_PATH, '', MOC_CONTENT, { created: true })],
		});

		const recovered = await executor.recover();

		expect(recovered.ok).toBe(true);
		if (recovered.ok) {
			expect(recovered.value[0]?.state).toBe('rolled-back');
			expect(recovered.value[0]?.files).toEqual([
				{ path: MOC_PATH, outcome: 'already-restored' },
			]);
		}
		expect(fixture.deleteCalls()).toBe(0);
	});
});
