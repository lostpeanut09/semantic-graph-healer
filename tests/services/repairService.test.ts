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
	type PlannerSnapshot,
	type RepairPlannerFn,
	type RepairValidator,
} from '../../src/services/repairService';
import type { NoteFacts } from '../../src/model/noteFacts';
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
	edges?: (path: string) => readonly TypedEdge[];
	plannerSnapshot?: () => PlannerSnapshot | undefined;
	tagSettings?: () => { threshold: number; exclusions: readonly string[] };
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
	const edges = options.edges ?? vi.fn((_path: string): readonly TypedEdge[] => []);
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
		...(options.plannerSnapshot === undefined ? {} : { plannerSnapshot: options.plannerSnapshot }),
		...(options.tagSettings === undefined ? {} : { tagSettings: options.tagSettings }),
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

		it('rejects a never-resolving validator at exactly its budget and leaks no timer', async () => {
			vi.useFakeTimers();
			try {
				const hanging: RepairValidator = {
					timeoutMs: 1000,
					validate: () => new Promise(() => undefined),
				};
				const harness = createHarness({ plannerValidators: [hanging] });
				const baseline = vi.getTimerCount();
				let settled = false;
				const promise = harness.service
					.review(reciprocalSuggestion())
					.then((reviewed) => {
						settled = true;
						return reviewed;
					});
				await vi.advanceTimersByTimeAsync(999);
				expect(settled).toBe(false);
				await vi.advanceTimersByTimeAsync(1);
				const reviewed = await promise;
				expect(settled).toBe(true);
				expect(reviewed.ok).toBe(false);
				if (!reviewed.ok) {
					expect(reviewed.error.message).toContain('validator timeout after 1000ms');
				}
				expect(vi.getTimerCount()).toBe(baseline);
			} finally {
				vi.useRealTimers();
			}
		});

		it('keeps processing the next suggestion after a validator timeout (slot reusable)', async () => {
			vi.useFakeTimers();
			try {
				let hang = true;
				const switchable: RepairValidator = {
					timeoutMs: 500,
					validate: async (suggestion) =>
						hang && suggestion.payload['to'] === 'B.md'
							? new Promise<{ ok: true }>(() => undefined)
							: { ok: true },
				};
				const harness = createHarness({ plannerValidators: [switchable] });
				const baseline = vi.getTimerCount();
				const first = harness.service.review(reciprocalSuggestion());
				await vi.advanceTimersByTimeAsync(500);
				const timedOut = await first;
				expect(timedOut.ok).toBe(false);

				hang = false;
				const reviewed = await harness.service.review(reciprocalSuggestion());
				expect(reviewed.ok).toBe(true);
				expect(vi.getTimerCount()).toBe(baseline);
			} finally {
				vi.useRealTimers();
			}
		});

		it('continues a batch past a timed-out item and reports it validator-rejected', async () => {
			vi.useFakeTimers();
			try {
				const hangingForB: RepairValidator = {
					timeoutMs: 1000,
					validate: async (suggestion) =>
						suggestion.payload['to'] === 'B.md'
							? new Promise<{ ok: true }>(() => undefined)
							: { ok: true },
				};
				const harness = createHarness({ plannerValidators: [hangingForB] });
				const baseline = vi.getTimerCount();
				let settled = false;
				const promise = harness.service
					.prepareBatch([
						{ suggestion: reciprocalSuggestion(), finding: finding(reciprocalSuggestion()) },
						{
							suggestion: { kind: 'add-reciprocal', payload: { from: 'B.md', to: 'C.md' } },
							finding: finding({ kind: 'add-reciprocal', payload: { from: 'B.md', to: 'C.md' } }),
						},
					])
					.then((prepared) => {
						settled = true;
						return prepared;
					});
				await vi.advanceTimersByTimeAsync(999);
				expect(settled).toBe(false);
				await vi.advanceTimersByTimeAsync(1);
				const prepared = await promise;
				expect(prepared.items.map((item) => item.state)).toEqual(['skipped', 'pending']);
				expect(prepared.items[0]?.reason).toContain('validator timeout after 1000ms');
				expect(vi.getTimerCount()).toBe(baseline);
			} finally {
				vi.useRealTimers();
			}
		});

		it('lets a per-validator budget override the deps default and passes fast validators unchanged', async () => {
			vi.useFakeTimers();
			try {
				const hanging: RepairValidator = {
					timeoutMs: 250,
					validate: () => new Promise(() => undefined),
				};
				const harness = createHarness({ plannerValidators: [hanging], validatorTimeoutMs: 60_000 });
				const promise = harness.service.review(reciprocalSuggestion());
				await vi.advanceTimersByTimeAsync(250);
				const reviewed = await promise;
				expect(reviewed.ok).toBe(false);
				if (!reviewed.ok) {
					expect(reviewed.error.message).toContain('validator timeout after 250ms');
				}

				const fast: RepairValidator = {
					timeoutMs: 15_000,
					validate: async () => {
						await new Promise((resolve) => window.setTimeout(resolve, 20));
						return { ok: true };
					},
				};
				const fastHarness = createHarness({ plannerValidators: [fast] });
				const baseline = vi.getTimerCount();
				const fastPromise = fastHarness.service.review(reciprocalSuggestion());
				await vi.advanceTimersByTimeAsync(20);
				const fastReviewed = await fastPromise;
				expect(fastReviewed.ok).toBe(true);
				expect(vi.getTimerCount()).toBe(baseline);
			} finally {
				vi.useRealTimers();
			}
		});
	});
});

/**
 * The production-shaped planner closure (mirrors main.ts setupRepairPipeline):
 * forwards the service-supplied snapshot and the at-plan-time tag settings
 * into PlannerDeps without any hand-injected deps at the review call site.
 */
function productionShapedPlanner(
	extra: { readonly exists?: (path: string) => boolean } = {},
): RepairPlannerFn {
	return async (suggestion, deps) =>
		planForSuggestion(suggestion, {}, {
			edges: deps.edges,
			...(deps.snapshot === undefined
				? {}
				: {
						notes: deps.snapshot.notes,
						communities: deps.snapshot.communities,
						centrality: deps.snapshot.centrality,
					}),
			...(deps.tagSettings === undefined
				? {}
				: (() => {
						const tag = deps.tagSettings();
						return { tagThreshold: tag.threshold, tagExclusions: tag.exclusions };
					})()),
			...(extra.exists === undefined ? {} : { exists: extra.exists }),
		});
}

/** One note's facts for supplier fixtures (merged tags + frontmatter tags set apart). */
function supplierFacts(
	path: string,
	mergedTags: readonly string[],
	folder: string,
	frontmatterTags: readonly string[] = [],
): NoteFacts {
	return {
		path,
		name: path.replace(/\.md$/, '').split('/').pop() ?? path,
		folder,
		tags: [...mergedTags],
		headings: [],
		frontmatter: {
			multiValueKeys:
				frontmatterTags.length > 0 ? [{ key: 'tags', values: [...frontmatterTags] }] : [],
			scalars: {},
		},
		mtime: 0,
	};
}

/** The strong reconnect snapshot: Context shares tags, folder depth and max centrality. */
function strongSnapshot(): PlannerSnapshot {
	return {
		notes: new Map<string, NoteFacts>([
			['Orphan.md', supplierFacts('Orphan.md', ['chemistry', 'organic'], 'notes/sub')],
			[
				'notes/sub/Context.md',
				supplierFacts('notes/sub/Context.md', ['chemistry', 'organic'], 'notes/sub'),
			],
			['Other.md', supplierFacts('Other.md', ['chemistry'], '')],
		]),
		communities: new Map([
			['Orphan.md', 7],
			['notes/sub/Context.md', 7],
			['Other.md', 3],
		]),
		centrality: new Map([
			['Orphan.md', 0],
			['notes/sub/Context.md', 10],
			['Other.md', 1],
		]),
	};
}

describe('planner snapshot and tag settings suppliers', () => {
	it('reviews reconnect-orphan through the snapshot supplier alone, with zero writes', async () => {
		const harness = createHarness({
			planner: productionShapedPlanner(),
			plannerSnapshot: () => strongSnapshot(),
			files: () => ['Orphan.md', 'notes/sub/Context.md', 'Other.md'],
		});

		const reviewed = await harness.service.review({
			kind: 'reconnect-orphan',
			payload: { note: 'Orphan.md' },
		});

		expect(reviewed.ok).toBe(true);
		if (!reviewed.ok) return;
		expect(reviewed.value.steps).toEqual([
			{ kind: 'append-link', file: 'Orphan.md', linktext: 'notes/sub/Context' },
		]);
		expect(harness.fixture.processCalls()).toBe(0);
	});

	it('returns the typed missing-snapshot rejection (never a throw) before any snapshot exists', async () => {
		const harness = createHarness({
			planner: productionShapedPlanner(),
			plannerSnapshot: () => undefined,
			files: () => ['Orphan.md'],
		});

		const reviewed = await harness.service.review({
			kind: 'reconnect-orphan',
			payload: { note: 'Orphan.md' },
		});

		expect(reviewed.ok).toBe(false);
		if (!reviewed.ok) {
			expect(reviewed.error.kind).toBe('unknown_suggestion');
			if (reviewed.error.kind === 'unknown_suggestion') {
				expect(reviewed.error.message).toContain('communities');
			}
		}
	});

	it('rebuilds the snapshot from current facts on every review (no service-side caching)', async () => {
		const base = strongSnapshot();
		const notes = new Map(base.notes);
		notes.set('notes/sub/Context.md', supplierFacts('notes/sub/Context.md', [], 'notes/sub'));
		let calls = 0;
		const harness = createHarness({
			planner: productionShapedPlanner(),
			plannerSnapshot: () => {
				calls += 1;
				return { ...base, notes };
			},
			files: () => ['Orphan.md', 'notes/sub/Context.md', 'Other.md'],
		});
		const suggestion: Suggestion = { kind: 'reconnect-orphan', payload: { note: 'Orphan.md' } };

		const first = await harness.service.review(suggestion);
		expect(first.ok).toBe(false);

		notes.set(
			'notes/sub/Context.md',
			supplierFacts('notes/sub/Context.md', ['chemistry', 'organic'], 'notes/sub'),
		);
		const second = await harness.service.review(suggestion);
		expect(second.ok).toBe(true);
		expect(calls).toBe(2);
	});

	it('reads tag settings at plan time: flipping the threshold flips the propagate-tags outcome', async () => {
		const parent = 'P.md';
		const children = ['C1.md', 'C2.md', 'C3.md', 'C4.md', 'C5.md'];
		const upEdge = (child: string): TypedEdge => ({
			source: child,
			target: parent,
			kind: 'explicit',
			confidence: 1,
			linktext: 'P',
			provenance: 'frontmatter',
			provenanceKey: 'up',
			resolved: true,
		});
		const childSet = new Set(children);
		const notes = new Map<string, NoteFacts>([
			[parent, supplierFacts(parent, ['chemistry'], '', ['chemistry'])],
			...children.map(
				(child) =>
					[
						child,
						supplierFacts(child, child === 'C5.md' ? [] : ['chemistry'], ''),
					] as const,
			),
		]);
		let threshold = 0.9;
		const harness = createHarness({
			planner: productionShapedPlanner(),
			plannerSnapshot: () => ({
				notes,
				communities: new Map(),
				centrality: new Map(),
			}),
			tagSettings: () => ({ threshold, exclusions: [] }),
			edges: (path) => (childSet.has(path) ? [upEdge(path)] : []),
			files: () => [parent, ...children],
		});
		const suggestion: Suggestion = {
			kind: 'propagate-tags',
			payload: { parent, tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 },
		};

		// Coverage is 0.80: refused at a 0.90 supplier threshold...
		const refused = await harness.service.review(suggestion);
		expect(refused.ok).toBe(false);

		// ...and planned the moment the supplier flips, with no reconstruction.
		threshold = 0.6;
		const planned = await harness.service.review(suggestion);
		expect(planned.ok).toBe(true);
		if (planned.ok) {
			expect(planned.value.steps).toEqual([
				{ kind: 'frontmatter-tag-insert', file: 'C5.md', tag: 'chemistry' },
			]);
		}
	});

	it('reviews and batch-prepares a create-moc whose new file is not in the vault file list yet', async () => {
		const harness = createHarness({
			planner: productionShapedPlanner({ exists: () => false }),
			files: () => ['A.md', 'B.md', 'C.md'],
		});
		const suggestion: Suggestion = {
			kind: 'create-moc',
			payload: { community: 7, title: 'MOC - Notes', members: ['A.md', 'B.md'] },
		};

		const reviewed = await harness.service.review(suggestion);
		expect(reviewed.ok).toBe(true);
		if (reviewed.ok) {
			expect(reviewed.value.steps).toEqual([
				{
					kind: 'create-file',
					file: 'MOC - Notes.md',
					content: '# MOC - Notes\n- [[A]]\n- [[B]]\n',
				},
			]);
		}

		const prepared = await harness.service.prepareBatch([
			{
				suggestion,
				finding: {
					id: 'finding-moc',
					kind: 'missing-reciprocal',
					confidence: 1,
					notes: ['A.md'],
					explanation: 'test finding',
					suggestion,
				},
			},
		]);
		expect(prepared.items.map((item) => item.state)).toEqual(['pending']);
	});
});

function reciprocalSuggestion(): Suggestion {
	return { kind: 'add-reciprocal', payload: { from: 'A.md', to: 'B.md' } };
}
