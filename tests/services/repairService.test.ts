import { describe, expect, it, vi } from 'vitest';
import { SerialQueue } from '../../src/infra/serialQueue';
import { RepairExecutor } from '../../src/core/repair/executor';
import { planForSuggestion } from '../../src/core/repair/planner';
import { normalizePair } from '../../src/core/repair/ignore';
import { fnv1aHex } from '../../src/model/hash';
import {
	MEMENTO_SCHEMA_VERSION,
	type BatchReport,
	type HistoryEntry,
	type HistoryPort,
	type MementoBatch,
	type MementoPort,
	type RepairPlan,
} from '../../src/core/repair/repairPlan';
import type { Suggestion } from '../../src/core/detection/types';
import type { TypedEdge } from '../../src/model/graph';
import type { ConfirmationToken } from '../../src/ui/repairConfirmationModal';
import {
	REPAIR_REPORT_EVENT,
	RepairService,
	type RepairPlannerFn,
	type RepairValidator,
} from '../../src/services/repairService';
import { createRepairVault } from '../fixtures/repairVault';

const tokenFor = (plan: RepairPlan): ConfirmationToken => ({
	confirmedByUser: true,
	planId: plan.id,
});

/** A token-shaped value that is not a proof: the service must refuse it. */
const FAKE_TOKEN = {} as ConfirmationToken;

/** In-memory journal implementing the port; the durable store is a separate plan. */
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

interface HarnessOptions {
	planner?: RepairPlannerFn;
	files?: () => readonly string[];
	plannerValidators?: readonly RepairValidator[];
	validatorTimeoutMs?: number;
}

function createHarness(options: HarnessOptions = {}) {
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
	const ignored = new Set<string>();
	const pairKey = (a: string, b: string): string | null => {
		const normalized = normalizePair(a, b);
		return normalized.ok ? normalized.value : null;
	};
	const ignore = {
		add: vi.fn(async (a: string, b: string) => {
			const key = pairKey(a, b);
			if (key !== null) ignored.add(key);
		}),
		has: (a: string, b: string) => {
			const key = pairKey(a, b);
			return key !== null && ignored.has(key);
		},
	};
	const edges = vi.fn((_path: string): readonly TypedEdge[] => []);
	const whenIdle = vi.fn(async () => undefined);
	// The index dep has no runExclusive member by contract; a fake that would throw
	// proves the service never reaches for one even when handed the whole service.
	const runExclusive = vi.fn(async () => {
		throw new Error('the repair service must never call index.runExclusive');
	});
	const index = { whenIdle, runExclusive };
	const planner =
		options.planner ??
		(async (suggestion: Suggestion) => planForSuggestion(suggestion, {}, {}));
	const service = new RepairService({
		executor,
		planner,
		memento,
		history,
		ignore,
		edges,
		index,
		files: options.files ?? (() => fixture.app.vault.getMarkdownFiles().map((file) => file.path)),
		now: () => 42,
		...(options.plannerValidators === undefined
			? {}
			: { plannerValidators: options.plannerValidators }),
		...(options.validatorTimeoutMs === undefined
			? {}
			: { validatorTimeoutMs: options.validatorTimeoutMs }),
	});
	return { fixture, queue, memento, history, executor, service, ignore, edges, index, whenIdle, runExclusive };
}

/** One single-file append plan; the executor's own tests cover the multi-step shapes. */
function appendPlan(file: string, linktext: string, batchId: string): RepairPlan {
	return {
		id: `plan-${batchId}`,
		batchId,
		reason: { suggestionKind: 'add-reciprocal' },
		steps: [{ kind: 'append-link', file, linktext }],
	};
}

/** Applies one plan with the real token and fails the test if it did not apply. */
async function applyOne(harness: ReturnType<typeof createHarness>, plan: RepairPlan) {
	const result = await harness.service.apply(plan, tokenFor(plan));
	expect(result.ok).toBe(true);
	return result;
}

describe('RepairService', () => {
	describe('review', () => {
		it('returns a validated plan preview and writes nothing', async () => {
			const harness = createHarness();

			const reviewed = await harness.service.review({
				kind: 'add-reciprocal',
				payload: { from: 'A.md', to: 'B.md' },
			});

			expect(reviewed.ok).toBe(true);
			expect(harness.fixture.processCalls()).toBe(0);
			expect(harness.memento.batches.size).toBe(0);
		});

		it('hands the planner the injected edge provider for the payload note', async () => {
			const plan = appendPlan('A.md', 'B', 'batch-edges');
			const planner = vi.fn(async (_suggestion: Suggestion, deps: { edges: (path: string) => readonly TypedEdge[] }) => {
				deps.edges('A.md');
				return { ok: true as const, value: plan };
			});
			const harness = createHarness({ planner });

			await harness.service.review({
				kind: 'resolve-conflict',
				payload: { note: 'A.md', key: 'up', values: ['B.md'] },
			});

			expect(harness.edges).toHaveBeenCalledWith('A.md');
		});

		it('rejects a plan that targets a note no longer in the vault', async () => {
			const harness = createHarness();
			await harness.fixture.externalDelete('C.md');

			const reviewed = await harness.service.review({
				kind: 'add-reciprocal',
				payload: { from: 'C.md', to: 'A.md' },
			});

			expect(reviewed.ok).toBe(false);
			if (!reviewed.ok) expect(reviewed.error.kind).toBe('not_found');
		});
	});

	describe('apply', () => {
		it('refuses a destructive apply without a token and performs zero writes', async () => {
			const harness = createHarness();
			const plan = appendPlan('A.md', 'B', 'batch-no-token');

			const applied = await harness.service.apply(plan, FAKE_TOKEN);

			expect(applied.ok).toBe(false);
			if (!applied.ok) expect(applied.error.kind).toBe('confirmation_required');
			expect(harness.fixture.processCalls()).toBe(0);
			expect(harness.memento.batches.size).toBe(0);
			expect(harness.whenIdle).not.toHaveBeenCalled();
		});

		it('awaits the index once, never takes an exclusive section and publishes the batch', async () => {
			const harness = createHarness();
			const plan = appendPlan('A.md', 'B', 'batch-apply');
			const reports: BatchReport[] = [];
			harness.service.addEventListener(REPAIR_REPORT_EVENT, (event) => {
				reports.push((event as CustomEvent<BatchReport>).detail);
			});

			const applied = await applyOne(harness, plan);

			expect(harness.whenIdle).toHaveBeenCalledTimes(1);
			expect(harness.runExclusive).not.toHaveBeenCalled();
			expect(harness.fixture.processCalls()).toBe(1);
			expect(reports).toHaveLength(1);
			expect(applied.ok && reports[0]).toEqual(applied.ok ? applied.value : null);
		});

		it('returns a typed error instead of throwing when a vault write fails', async () => {
			const harness = createHarness();
			harness.fixture.failWriteAt(1);
			const plan = appendPlan('A.md', 'B', 'batch-fail');

			const applied = await harness.service.apply(plan, tokenFor(plan));

			expect(applied.ok).toBe(false);
			if (!applied.ok) expect(['vault', 'pre_state_mismatch', 'not_found']).toContain(applied.error.kind);
		});

		it('rejects a token minted for another plan and writes nothing', async () => {
			const harness = createHarness();
			const plan = appendPlan('A.md', 'B', 'batch-bound');
			const other = appendPlan('A.md', 'B', 'batch-other');

			const applied = await harness.service.apply(plan, tokenFor(other));

			expect(applied.ok).toBe(false);
			if (!applied.ok) expect(applied.error.kind).toBe('confirmation_required');
			expect(harness.fixture.processCalls()).toBe(0);
		});

		it('rejects a reused token after the first apply', async () => {
			const harness = createHarness();
			const plan = appendPlan('A.md', 'B', 'batch-once');
			const token = tokenFor(plan);
			expect((await harness.service.apply(plan, token)).ok).toBe(true);

			const second = await harness.service.apply(plan, token);

			expect(second.ok).toBe(false);
			if (!second.ok) expect(second.error.kind).toBe('confirmation_required');
		});

		it('serializes concurrent applies instead of interleaving writes', async () => {
			const harness = createHarness();
			const firstPlan = appendPlan('A.md', 'B', 'batch-one');
			const secondPlan = appendPlan('B.md', 'C', 'batch-two');

			const [first, second] = await Promise.all([
				harness.service.apply(firstPlan, tokenFor(firstPlan)),
				harness.service.apply(secondPlan, tokenFor(secondPlan)),
			]);

			expect(first.ok && second.ok).toBe(true);
			expect(harness.fixture.writeLog()).toEqual([
				'start:A.md',
				'end:A.md',
				'start:B.md',
				'end:B.md',
			]);
		});
	});

	describe('undo', () => {
		it('restores the batch and explains a second undo instead of writing', async () => {
			const harness = createHarness();
			const original = harness.fixture.content('A.md');
			await applyOne(harness, appendPlan('A.md', 'B', 'batch-undo'));

			const undone = await harness.service.undo('batch-undo');

			expect(undone.ok).toBe(true);
			expect(harness.fixture.content('A.md')).toBe(original);
			const again = await harness.service.undo('batch-undo');
			expect(again.ok).toBe(false);
			if (!again.ok) expect(again.error.kind).toBe('already_undone');
			expect(harness.fixture.processCalls()).toBe(2);
		});
	});

	describe('ignore', () => {
		it('persists a pair through the ignore store and reads it back', async () => {
			const harness = createHarness();

			const ignored = await harness.service.ignorePair('B.md', 'A.md');

			expect(ignored.ok).toBe(true);
			expect(harness.ignore.add).toHaveBeenCalledWith('B.md', 'A.md');
			expect(harness.service.isIgnoredPair('A.md', 'B.md')).toBe(true);
		});

		it('rejects a self pair without touching the store', async () => {
			const harness = createHarness();

			const ignored = await harness.service.ignorePair('A.md', 'A.md');

			expect(ignored.ok).toBe(false);
			expect(harness.ignore.add).not.toHaveBeenCalled();
		});
	});

	describe('history', () => {
		it('exposes session entries plus the persisted journal as data', async () => {
			const harness = createHarness();
			await applyOne(harness, appendPlan('A.md', 'B', 'batch-history'));

			const data = await harness.service.history();

			expect(data.session.map((entry) => entry.batchId)).toEqual(['batch-history']);
			expect(data.persisted.map((batch) => batch.batchId)).toEqual(['batch-history']);
		});
	});

	describe('recover', () => {
		it('classifies a prepared batch and reports a conflict instead of marking it applied', async () => {
			const harness = createHarness();
			const before = 'the image a crash interrupted';
			const after = 'the image it never reached';
			await harness.memento.prepare({
				batchId: 'batch-crash',
				schemaVersion: MEMENTO_SCHEMA_VERSION,
				createdAt: 1,
				lastAccessedAt: 1,
				state: 'prepared',
				reason: { suggestionKind: 'add-reciprocal' },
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

			const recovered = await harness.service.recover();

			expect(recovered.ok).toBe(true);
			if (recovered.ok) expect(recovered.value[0]?.state).toBe('partial');
			expect(harness.memento.batches.get('batch-crash')?.state).toBe('partial');
		});
	});

	describe('plannerValidators seam', () => {
		const finding = (suggestion: Suggestion) => ({
			id: `finding-${suggestion.kind}-${typeof suggestion.payload['to'] === 'string' ? suggestion.payload['to'] : ''}`,
			kind: 'missing-reciprocal' as const,
			confidence: 0.95,
			notes: [] as readonly string[],
			explanation: 'validator test',
			suggestion,
		});

		it('is a no-op when no validators are configured', async () => {
			const harness = createHarness();
			const reviewed = await harness.service.review(reciprocalSuggestion());
			expect(reviewed.ok).toBe(true);
			const prepared = await harness.service.prepareBatch([
				{ suggestion: reciprocalSuggestion(), finding: finding(reciprocalSuggestion()) },
			]);
			expect(prepared.items.map((item) => item.state)).toEqual(['pending']);
		});

		it('skips a rejected item in batch and returns a typed error on single review, never throwing', async () => {
			const rejecting: RepairValidator = {
				kinds: ['add-reciprocal'],
				validate: async (_suggestion, plan) =>
					plan.steps.some((step) => step.kind === 'append-link' && step.linktext === 'B')
						? { ok: false, reason: 'test double says no to B' }
						: { ok: true },
			};
			const harness = createHarness({ plannerValidators: [rejecting] });

			const reviewed = await harness.service.review(reciprocalSuggestion());
			expect(reviewed.ok).toBe(false);
			if (!reviewed.ok) expect(reviewed.error.message).toContain('test double says no to B');
			expect(harness.fixture.processCalls()).toBe(0);

			const prepared = await harness.service.prepareBatch([
				{ suggestion: reciprocalSuggestion(), finding: finding(reciprocalSuggestion()) },
				{
					suggestion: { kind: 'add-reciprocal', payload: { from: 'B.md', to: 'C.md' } },
					finding: finding({ kind: 'add-reciprocal', payload: { from: 'B.md', to: 'C.md' } }),
				},
			]);
			expect(prepared.items.map((item) => item.state)).toEqual(['skipped', 'pending']);
			expect(prepared.items[0]?.reason).toContain('test double says no to B');

			const result = await harness.service.executeBatch(prepared);
			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.value.items.map((item) => item.state)).toEqual(['skipped', 'applied']);
			}
			expect(harness.fixture.processCalls()).toBe(1);
		});

		it('scopes validators by kind and passes only (suggestion, plan)', async () => {
			const seenArity: number[] = [];
			const scoped: RepairValidator = {
				kinds: ['create-moc'],
				validate: async (...args: unknown[]) => {
					seenArity.push(args.length);
					return { ok: false, reason: 'never consulted for reciprocals' };
				},
			};
			const harness = createHarness({ plannerValidators: [scoped] });
			const reviewed = await harness.service.review(reciprocalSuggestion());
			expect(reviewed.ok).toBe(true);
			expect(seenArity).toEqual([]);

			const probe: RepairValidator = {
				validate: async (...args: unknown[]) => {
					seenArity.push(args.length);
					return { ok: true };
				},
			};
			const probed = createHarness({ plannerValidators: [probe] });
			await probed.service.review(reciprocalSuggestion());
			expect(seenArity).toEqual([2]);
		});

		it('maps a throwing validator to a rejection instead of propagating', async () => {
			const throwing: RepairValidator = {
				validate: async () => {
					throw new Error('validator exploded');
				},
			};
			const harness = createHarness({ plannerValidators: [throwing] });
			const reviewed = await harness.service.review(reciprocalSuggestion());
			expect(reviewed.ok).toBe(false);
			const prepared = await harness.service.prepareBatch([
				{ suggestion: reciprocalSuggestion(), finding: finding(reciprocalSuggestion()) },
			]);
			expect(prepared.items.map((item) => item.state)).toEqual(['skipped']);
			expect(prepared.items[0]?.reason).toContain('validator exploded');
			expect(harness.fixture.processCalls()).toBe(0);
		});

		it('times out a slow validator only when a timeout budget is injected', async () => {
			const slow: RepairValidator = {
				validate: async () => {
					await new Promise((resolve) => window.setTimeout(resolve, 60));
					return { ok: true };
				},
			};
			const harness = createHarness({ plannerValidators: [slow], validatorTimeoutMs: 10 });
			const reviewed = await harness.service.review(reciprocalSuggestion());
			expect(reviewed.ok).toBe(false);
			if (!reviewed.ok) expect(reviewed.error.message).toContain('timed out');
		});
	});
});

function reciprocalSuggestion(): Suggestion {
	return { kind: 'add-reciprocal', payload: { from: 'A.md', to: 'B.md' } };
}
