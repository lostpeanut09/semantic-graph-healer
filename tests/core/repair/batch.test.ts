import { describe, expect, it, vi } from 'vitest';
import { SerialQueue } from '../../../src/infra/serialQueue';
import {
	BATCH_KIND_TABLE,
	classifySuggestionKind,
	composeBatch,
	effectiveConfidence,
	isDestructiveSuggestionKind,
	type BatchItemInput,
} from '../../../src/core/repair/batch';
import { RepairExecutor } from '../../../src/core/repair/executor';
import { planForSuggestion } from '../../../src/core/repair/planner';
import type { RepairPlan } from '../../../src/core/repair/repairPlan';
import type { Finding, Suggestion, SuggestionKind } from '../../../src/core/detection/types';
import type { TypedEdge } from '../../../src/model/graph';
import type { ConfirmationToken } from '../../../src/ui/repairConfirmationModal';
import {
	BATCH_PROGRESS_EVENT,
	InMemoryMemento,
	REPAIR_REPORT_EVENT,
	RepairService,
	SessionHistory,
	type BatchProgressDetail,
	type RepairPlannerFn,
} from '../../../src/services/repairService';
import { createRepairVault, type RepairVaultFixture } from '../../fixtures/repairVault';

const ALL_SUGGESTION_KINDS: readonly SuggestionKind[] = [
	'reconnect-orphan',
	'create-note',
	'triple-relink',
	'add-reciprocal',
	'break-cycle',
	'add-outgoing-links',
	'split-moc',
	'add-middle-link',
	'choose-branch',
	'resolve-conflict',
	'swap-direction',
	'add-children',
	'strengthen-bridge',
	'merge-cluster',
	'consolidate-folder',
	'add-canvas-edge',
	'create-moc',
	'propagate-tags',
];

function findingFor(suggestion: Suggestion, confidence = 0.95): Finding {
	return {
		id: `finding-${suggestion.kind}`,
		kind: 'missing-reciprocal',
		confidence,
		notes: [],
		explanation: 'test finding',
		suggestion,
	};
}

function inputFor(suggestion: Suggestion, confidence = 0.95): BatchItemInput {
	return { suggestion, finding: findingFor(suggestion, confidence) };
}

function reciprocal(from: string, to: string): Suggestion {
	return { kind: 'add-reciprocal', payload: { from, to } };
}

const tokenFor = (plan: RepairPlan): ConfirmationToken => ({
	confirmedByUser: true,
	planId: plan.id,
});

interface HarnessOptions {
	planner?: RepairPlannerFn;
	edges?: (path: string) => readonly TypedEdge[];
	batchThresholds?: Readonly<Partial<Record<SuggestionKind, number>>>;
}

function createHarness(options: HarnessOptions = {}) {
	const fixture: RepairVaultFixture = createRepairVault();
	const memento = new InMemoryMemento();
	const history = new SessionHistory();
	const logs: string[] = [];
	const executor = new RepairExecutor({
		queue: new SerialQueue(),
		memento,
		history,
		vault: fixture.vault,
		now: () => 42,
		log: (message) => logs.push(message),
	});
	const planner: RepairPlannerFn =
		options.planner ?? (async (suggestion) => planForSuggestion(suggestion, {}, {}));
	const service = new RepairService({
		executor,
		planner,
		memento,
		history,
		ignore: { add: async () => undefined, has: () => false },
		edges: options.edges ?? (() => []),
		index: { whenIdle: async () => undefined },
		files: () => fixture.app.vault.getMarkdownFiles().map((file) => file.path),
		now: () => 42,
		log: (message) => logs.push(message),
		...(options.batchThresholds === undefined ? {} : { batchThresholds: options.batchThresholds }),
	});
	return { fixture, memento, history, executor, service, logs };
}

describe('batch tracer: prepare -> execute (one plan, one memento) -> undoBatch', () => {
	it('applies two eligible suggestions on distinct files and undoes byte-for-byte', async () => {
		const harness = createHarness();
		const originals = harness.fixture.contents();
		const progress: BatchProgressDetail[] = [];
		harness.service.addEventListener(BATCH_PROGRESS_EVENT, (event) => {
			progress.push((event as CustomEvent<BatchProgressDetail>).detail);
		});

		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md')),
			inputFor(reciprocal('B.md', 'C.md')),
		]);

		expect(harness.fixture.writeLog()).toEqual([]);
		expect(harness.fixture.processCalls()).toBe(0);
		expect(prepared.items.map((item) => item.state)).toEqual(['pending', 'pending']);
		expect(prepared.plan.steps).toHaveLength(2);
		expect(prepared.requiresConfirmation).toBe(false);

		const result = await harness.service.executeBatch(prepared);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.batchId).toBe(prepared.plan.batchId);
		expect(result.value.planId).toBe(prepared.plan.id);
		expect(result.value.items.map((item) => item.state)).toEqual(['applied', 'applied']);
		expect(result.value.report.state).toBe('applied');
		expect(harness.history.list()).toHaveLength(1);
		const batch = await harness.memento.load(prepared.plan.batchId);
		expect(batch?.state).toBe('applied');
		expect(batch?.files.map((file) => file.path)).toEqual(['A.md', 'B.md']);
		expect(harness.fixture.content('A.md')).toContain('%% sgh:repair %% [[B]]');
		expect(harness.fixture.content('B.md')).toContain('%% sgh:repair %% [[C]]');
		expect(progress.filter((entry) => entry.phase === 'written')).toHaveLength(2);

		const undone = await harness.service.undoBatch(prepared.plan.batchId);

		expect(undone.ok).toBe(true);
		expect(harness.fixture.contents()).toEqual(originals);
	});

	it('rolls back in reverse when a later write fails; every pending item fails with the cause', async () => {
		const harness = createHarness();
		const originals = harness.fixture.contents();
		harness.fixture.failWriteAt(2);
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md')),
			inputFor(reciprocal('B.md', 'C.md')),
		]);

		const result = await harness.service.executeBatch(prepared);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.report.state).toBe('rolled-back');
		expect(result.value.items.map((item) => item.state)).toEqual(['failed', 'failed']);
		expect(result.value.items[1]?.reason).toContain('injected write failure at call 2');
		expect(result.value.items[0]?.reason).toContain('rolled back');
		expect(harness.fixture.contents()).toEqual(originals);
	});

	it('reports partial + conflict items when a rollback restore itself conflicts', async () => {
		const harness = createHarness();
		harness.fixture.failWriteAt(2);
		harness.fixture.beforeWrite(3, async () => {
			await harness.fixture.externalModify('A.md', '# A externally edited\n');
		});
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md')),
			inputFor(reciprocal('B.md', 'C.md')),
		]);

		const result = await harness.service.executeBatch(prepared);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.report.state).toBe('partial');
		expect(result.value.items.map((item) => item.state)).toEqual(['conflict', 'failed']);
		expect(harness.fixture.content('A.md')).toBe('# A externally edited\n');
	});

	it('refuses undo all-or-none after a post-batch external edit', async () => {
		const harness = createHarness();
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md')),
			inputFor(reciprocal('B.md', 'C.md')),
		]);
		const applied = await harness.service.executeBatch(prepared);
		expect(applied.ok).toBe(true);
		const afterImages = harness.fixture.contents();
		await harness.fixture.externalModify('A.md', '# A changed after the batch\n');

		const undone = await harness.service.undoBatch(prepared.plan.batchId);

		expect(undone.ok).toBe(false);
		expect(harness.fixture.content('A.md')).toBe('# A changed after the batch\n');
		expect(harness.fixture.content('B.md')).toBe(afterImages['B.md']);
	});

	it('skips an unplannable kind with the typed planner reason and still applies the rest', async () => {
		const harness = createHarness();
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md')),
			inputFor({ kind: 'split-moc', payload: { file: 'C.md' } }),
		]);

		expect(prepared.items.map((item) => item.state)).toEqual(['pending', 'skipped']);
		expect(prepared.items[1]?.reason).toContain('unknown_suggestion');

		const result = await harness.service.executeBatch(prepared);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.items.map((item) => item.state)).toEqual(['applied', 'skipped']);
		expect(harness.fixture.processCalls()).toBe(1);
		expect(harness.fixture.content('A.md')).toContain('%% sgh:repair %% [[B]]');
	});

	it('refuses a token minted for a different plan and executes with the prepared plan token', async () => {
		const harness = createHarness();
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md')),
		]);
		const otherPlan: RepairPlan = { ...prepared.plan, id: 'plan-someone-else' };

		const refused = await harness.service.executeBatch(prepared, tokenFor(otherPlan));

		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.error.kind).toBe('confirmation_required');
		expect(harness.fixture.processCalls()).toBe(0);

		const executed = await harness.service.executeBatch(prepared, tokenFor(prepared.plan));

		expect(executed.ok).toBe(true);
		expect(harness.fixture.processCalls()).toBe(1);
	});

	it('requires confirmation iff a composed step is destructive-classified, and enforces it', async () => {
		const destructivePlan = (suggestion: Suggestion): Promise<{ ok: true; value: RepairPlan }> =>
			Promise.resolve({
				ok: true,
				value: {
					id: 'plan-destructive',
					batchId: 'batch-destructive',
					reason: { suggestionKind: suggestion.kind },
					steps: [
						{
							kind: 'frontmatter-value-rewrite',
							file: 'C.md',
							key: 'up',
							from: '[[A]]',
							to: '[[B]]',
							predicate: 'frontmatter-value-holds-from',
						},
					],
				},
			});
		const harness = createHarness({
			planner: async (suggestion) =>
				suggestion.kind === 'break-cycle'
					? destructivePlan(suggestion)
					: planForSuggestion(suggestion, {}, {}),
		});
		const prepared = await harness.service.prepareBatch([
			inputFor({ kind: 'break-cycle', payload: { file: 'C.md' } }),
		]);

		expect(prepared.items.map((item) => item.state)).toEqual(['pending']);
		expect(prepared.requiresConfirmation).toBe(true);

		const refused = await harness.service.executeBatch(prepared);
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.error.kind).toBe('confirmation_required');
		expect(harness.fixture.processCalls()).toBe(0);

		const executed = await harness.service.executeBatch(prepared, tokenFor(prepared.plan));
		expect(executed.ok).toBe(true);
		expect(harness.fixture.content('C.md')).toContain('up: "[[B]]"');
	});

	it('recomputes the confirmation requirement from the plan, not the caller flag', async () => {
		const harness = createHarness();
		const plan: RepairPlan = {
			id: 'plan-forge',
			batchId: 'batch-forge',
			reason: { suggestionKind: 'add-reciprocal' },
			steps: [{ kind: 'body-link-remove', file: 'A.md', linktext: 'C', predicate: 'body-holds-token' }],
		};
		const prepared = {
			plan,
			items: [{ suggestion: reciprocal('A.md', 'B.md'), state: 'pending' as const, files: ['A.md'] }],
			requiresConfirmation: false,
		};
		const refused = await harness.service.executeBatch(prepared);
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.error.kind).toBe('confirmation_required');
		expect(harness.fixture.processCalls()).toBe(0);
		const executed = await harness.service.executeBatch(prepared, tokenFor(plan));
		expect(executed.ok).toBe(true);
	});

	it('folds two appends to the same file into one memento entry and one write', async () => {
		const harness = createHarness();
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md')),
			inputFor(reciprocal('A.md', 'C.md')),
		]);

		expect(prepared.items.map((item) => item.state)).toEqual(['pending', 'pending']);
		const result = await harness.service.executeBatch(prepared);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.items.map((item) => item.state)).toEqual(['applied', 'applied']);
		expect(harness.fixture.processCalls()).toBe(1);
		expect(harness.fixture.content('A.md')).toContain('%% sgh:repair %% [[B]]');
		expect(harness.fixture.content('A.md')).toContain('%% sgh:repair %% [[C]]');
		const batch = await harness.memento.load(prepared.plan.batchId);
		expect(batch?.files).toHaveLength(1);
	});

	it('skips same-file mixed-kind items with batch-file-conflict and applies the rest', async () => {
		const harness = createHarness({
			planner: async (suggestion) => {
				if (suggestion.kind === 'add-middle-link') {
					return {
						ok: true,
						value: {
							id: 'plan-middle',
							batchId: 'batch-middle',
							reason: { suggestionKind: suggestion.kind },
							steps: [
								{ kind: 'body-link-edit', file: 'A.md', from: 'C', to: 'B' },
							],
						} satisfies RepairPlan,
					};
				}
				return planForSuggestion(suggestion, {}, {});
			},
		});
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md')),
			inputFor({ kind: 'add-middle-link', payload: { file: 'A.md' } }),
			inputFor(reciprocal('B.md', 'A.md')),
		]);

		expect(prepared.items.map((item) => item.state)).toEqual([
			'skipped',
			'skipped',
			'pending',
		]);
		expect(prepared.items[0]?.reason).toContain('batch-file-conflict');
		expect(prepared.items[1]?.reason).toContain('batch-file-conflict');
		expect(prepared.plan.steps).toHaveLength(1);
		// The label comes from the surviving items only, not the conflicted kind.
		expect(prepared.plan.reason.suggestionKind).toBe('add-reciprocal');

		const result = await harness.service.executeBatch(prepared);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.items.map((item) => item.state)).toEqual([
			'skipped',
			'skipped',
			'applied',
		]);
	});

	it('skips a duplicate create-file for one path and keeps the first creation intact', async () => {
		const harness = createHarness();
		const moc = (members: string[]): Suggestion => ({
			kind: 'create-moc',
			payload: { community: 1, title: 'MOC - Notes', members },
		});
		const prepared = await harness.service.prepareBatch([
			inputFor(moc(['A.md'])),
			inputFor(moc(['B.md'])),
		]);
		expect(prepared.items.map((item) => item.state)).toEqual(['pending', 'skipped']);
		expect(prepared.items[1]?.reason).toContain('batch-file-conflict');
		expect(prepared.plan.steps).toHaveLength(1);
		const result = await harness.service.executeBatch(prepared);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.items.map((item) => item.state)).toEqual(['applied', 'skipped']);
		expect(harness.fixture.content('MOC - Notes.md')).toContain('[[A]]');
		expect(harness.fixture.content('MOC - Notes.md')).not.toContain('[[B]]');
	});

	it('executor refuses a hand-built plan carrying two create-file steps for one path', async () => {
		const harness = createHarness();
		const plan: RepairPlan = {
			id: 'plan-dup',
			batchId: 'batch-dup',
			reason: { suggestionKind: 'create-moc' },
			steps: [
				{ kind: 'create-file', file: 'MOC - Notes.md', content: 'first\n' },
				{ kind: 'create-file', file: 'MOC - Notes.md', content: 'second\n' },
			],
		};
		const result = await harness.executor.execute(plan);
		expect(result.ok).toBe(false);
		expect(harness.fixture.app.vault.getFileByPath('MOC - Notes.md')).toBeNull();
		expect(harness.fixture.createCalls()).toBe(0);
	});

	it('refuses an empty composed plan instead of journaling an empty batch', async () => {
		const harness = createHarness();
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md'), 0.5),
		]);
		expect(prepared.plan.steps).toHaveLength(0);
		const result = await harness.service.executeBatch(prepared);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('vault');
		expect(harness.fixture.processCalls()).toBe(0);
		expect(await harness.memento.load(prepared.plan.batchId)).toBeNull();
	});

	it('publishes the batch report through the existing repair-report event', async () => {
		const harness = createHarness();
		const reports: unknown[] = [];
		harness.service.addEventListener(REPAIR_REPORT_EVENT, (event) => {
			reports.push((event as CustomEvent).detail);
		});
		const prepared = await harness.service.prepareBatch([inputFor(reciprocal('A.md', 'B.md'))]);
		await harness.service.executeBatch(prepared);
		expect(reports).toHaveLength(1);
	});

	it('keeps the write alive when a progress hook throws, logging the failure', async () => {
		const harness = createHarness();
		const plan: RepairPlan = {
			id: 'plan-hook',
			batchId: 'batch-hook',
			reason: { suggestionKind: 'add-reciprocal' },
			steps: [{ kind: 'append-link', file: 'A.md', linktext: 'B' }],
		};
		const result = await harness.executor.execute(plan, {
			onFileWritten: () => {
				throw new Error('progress hook exploded');
			},
		});
		expect(result.ok).toBe(true);
		expect(harness.fixture.content('A.md')).toContain('%% sgh:repair %% [[B]]');
		expect(harness.logs.some((line) => line.includes('progress hook exploded'))).toBe(true);
	});

	it('calls executor.execute exactly once per batch (one composed plan)', async () => {
		const harness = createHarness();
		const executeSpy = vi.spyOn(harness.executor, 'execute');
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md')),
			inputFor(reciprocal('B.md', 'C.md')),
			inputFor(reciprocal('C.md', 'A.md')),
		]);
		await harness.service.executeBatch(prepared);
		expect(executeSpy).toHaveBeenCalledTimes(1);
	});

	it('composeBatch groups per file and preserves pending kinds', () => {
		const composed = composeBatch([
			{
				suggestion: reciprocal('A.md', 'B.md'),
				plan: {
					id: 'plan-a',
					batchId: 'batch-a',
					reason: { suggestionKind: 'add-reciprocal' },
					steps: [{ kind: 'append-link', file: 'A.md', linktext: 'B' }],
				},
			},
		]);
		expect(composed.plan.steps).toHaveLength(1);
		expect(composed.items[0]?.state).toBe('pending');
		expect(composed.requiresConfirmation).toBe(false);
	});
});

describe('REP-04 gate table (classification, confidence source, threshold)', () => {
	it('pins every one of the 18 suggestion kinds in the table', () => {
		expect(Object.keys(BATCH_KIND_TABLE).sort()).toEqual([...ALL_SUGGESTION_KINDS].sort());
		for (const kind of ALL_SUGGESTION_KINDS) {
			expect(BATCH_KIND_TABLE[kind]).toBeDefined();
			expect(BATCH_KIND_TABLE[kind].threshold).toBeGreaterThan(0);
			expect(['finding', 'edge', 'planner']).toContain(BATCH_KIND_TABLE[kind].confidenceSource);
		}
	});

	it('classifies destructive kinds and fails closed on unknown kinds', () => {
		expect(isDestructiveSuggestionKind('resolve-conflict')).toBe(true);
		expect(isDestructiveSuggestionKind('break-cycle')).toBe(true);
		expect(isDestructiveSuggestionKind('swap-direction')).toBe(true);
		expect(isDestructiveSuggestionKind('add-reciprocal')).toBe(false);
		const unknown = classifySuggestionKind('not-a-real-kind');
		expect(unknown.destructive).toBe(true);
		expect(unknown.confidenceSource).toBe('finding');
	});

	it('pins the confidence-source column: edge-backed vs finding-only kinds', () => {
		expect(BATCH_KIND_TABLE['add-reciprocal'].confidenceSource).toBe('edge');
		expect(BATCH_KIND_TABLE['resolve-conflict'].confidenceSource).toBe('edge');
		expect(BATCH_KIND_TABLE['triple-relink'].confidenceSource).toBe('edge');
		expect(BATCH_KIND_TABLE['create-moc'].confidenceSource).toBe('finding');
		expect(BATCH_KIND_TABLE['split-moc'].confidenceSource).toBe('finding');
		expect(BATCH_KIND_TABLE['propagate-tags'].confidenceSource).toBe('planner');
		expect(BATCH_KIND_TABLE['propagate-tags'].destructive).toBe(false);
		// reconnect-orphan choice quality is planner-computed (top-1 HTR score);
		// the detector confidence 1.0 is never its batch confidence source.
		expect(BATCH_KIND_TABLE['reconnect-orphan'].confidenceSource).toBe('planner');
		expect(BATCH_KIND_TABLE['reconnect-orphan'].destructive).toBe(false);
	});

	it('effective confidence for add-reciprocal merges the derived source->target edge over the finding', () => {
		const edges = (path: string): readonly TypedEdge[] =>
			path === 'A.md'
				? [
						{
							source: 'A.md',
							target: 'B.md',
							kind: 'explicit',
							confidence: 0.9,
							linktext: 'B',
							provenance: 'body',
							resolved: true,
						},
					]
				: [];
		const effective = effectiveConfidence(inputFor(reciprocal('A.md', 'B.md'), 0.5), { edges });
		expect(effective.value).toBe(0.9);
		expect(effective.source).toContain('edge');
	});

	it('never lets an ai_generated edge beat an explicit edge at equal confidence', () => {
		const edge = (kind: TypedEdge['kind']): TypedEdge => ({
			source: 'A.md',
			target: 'B.md',
			kind,
			confidence: 0.9,
			linktext: 'B',
			provenance: 'body',
			resolved: true,
		});
		const edges = () => [edge('ai_generated'), edge('explicit')];
		const effective = effectiveConfidence(inputFor(reciprocal('A.md', 'B.md'), 0.5), { edges });
		expect(effective.value).toBe(0.9);
		expect(effective.detail).toContain('explicit');
		expect(effective.detail).not.toContain('ai_generated 0.90 wins');
	});

	it('never lets a sole ai_generated edge lift eligibility above the finding value', () => {
		const edges = (): readonly TypedEdge[] => [
			{
				source: 'A.md',
				target: 'B.md',
				kind: 'ai_generated',
				confidence: 0.95,
				linktext: 'B',
				provenance: 'body',
				resolved: true,
			},
		];
		const effective = effectiveConfidence(inputFor(reciprocal('A.md', 'B.md'), 0.5), { edges });
		expect(effective.value).toBe(0.5);
	});

	it('skips below-threshold items with effective vs threshold in the reason and writes nothing', async () => {
		const harness = createHarness();
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md'), 0.5),
			inputFor(reciprocal('B.md', 'C.md'), 0.95),
		]);
		expect(prepared.items.map((item) => item.state)).toEqual(['skipped', 'pending']);
		expect(prepared.items[0]?.reason).toContain('0.50');
		expect(prepared.items[0]?.reason).toContain('0.80');

		const result = await harness.service.executeBatch(prepared);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.items.map((item) => item.state)).toEqual(['skipped', 'applied']);
		expect(harness.fixture.content('A.md')).not.toContain('%% sgh:repair %% [[B]]');
	});

	it('marks a triple-relink plan destructive only under the replace-direct interpretation', () => {
		const suggestion: Suggestion = {
			kind: 'triple-relink',
			payload: { source: 'A.md', middle: 'B.md', target: 'C.md' },
		};
		const base = composeBatch([
			{
				suggestion,
				plan: {
					id: 'plan-chain',
					batchId: 'batch-chain',
					reason: { suggestionKind: 'triple-relink', interpretation: 'add-only' },
					steps: [{ kind: 'append-link', file: 'A.md', linktext: 'B' }],
				},
			},
		]);
		expect(base.requiresConfirmation).toBe(false);

		const destructive = composeBatch([
			{
				suggestion,
				plan: {
					id: 'plan-replace',
					batchId: 'batch-replace',
					reason: { suggestionKind: 'triple-relink', interpretation: 'replace-direct' },
					steps: [{ kind: 'append-link', file: 'A.md', linktext: 'B' }],
				},
			},
		]);
		expect(destructive.requiresConfirmation).toBe(true);
	});

	it('derives resolve-conflict edges from the payload pair and ignores edges for finding-only kinds', () => {
		const edge: TypedEdge = {
			source: 'A.md',
			target: 'B.md',
			kind: 'explicit',
			confidence: 0.95,
			linktext: 'B',
			provenance: 'frontmatter',
			resolved: true,
		};
		const conflict = effectiveConfidence(
			inputFor(
				{ kind: 'resolve-conflict', payload: { note: 'A.md', key: 'up', values: ['B.md'] } },
				0.5,
			),
			{ edges: () => [edge] },
		);
		expect(conflict.value).toBe(0.95);

		const findingOnly = effectiveConfidence(
			inputFor({ kind: 'create-moc', payload: { title: 'MOC - X' } }, 0.5),
			{ edges: () => [edge] },
		);
		expect(findingOnly.value).toBe(0.5);
		expect(findingOnly.source).toBe('finding');
	});

	it('fails closed when an edge-backed payload cannot be derived', () => {
		const effective = effectiveConfidence(
			inputFor({ kind: 'add-reciprocal', payload: {} }, 0.95),
			{ edges: () => [] },
		);
		expect(effective.destructive).toBe(true);
		expect(effective.source).toContain('fail-closed');
		expect(effective.value).toBe(0.95);
	});

	it('honours per-kind threshold overrides supplied through the service deps', async () => {
		const harness = createHarness({ batchThresholds: { 'add-reciprocal': 0.6 } });
		const prepared = await harness.service.prepareBatch([
			inputFor(reciprocal('A.md', 'B.md'), 0.7),
		]);
		expect(prepared.items.map((item) => item.state)).toEqual(['pending']);
	});
});
