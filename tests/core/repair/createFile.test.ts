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
			expect(second.error.kind === 'conflict' ? second.error.report.files : []).toEqual([
				{ path: MOC_PATH, outcome: 'conflict', message: expect.any(String) },
			]);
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
