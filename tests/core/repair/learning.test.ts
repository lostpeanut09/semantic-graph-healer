import { describe, expect, it, vi } from 'vitest';
import {
	adjust,
	applyWeight,
	canonicalizeLearnedWeights,
	clampWeight,
	learnedWeightFor,
	type LearningDirection,
	type LearnedWeights,
} from '../../../src/core/repair/learning';
import { evaluateBatchGate, type BatchItemInput } from '../../../src/core/repair/batch';
import { RepairExecutor } from '../../../src/core/repair/executor';
import { planForSuggestion } from '../../../src/core/repair/planner';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { settingsSchema } from '../../../src/model/schemas';
import { DEFAULT_SETTINGS } from '../../../src/types';
import { InMemoryMemento, RepairService, SessionHistory } from '../../../src/services/repairService';
import type { Finding, Suggestion, SuggestionKind } from '../../../src/core/detection/types';
import type { ConfirmationToken } from '../../../src/ui/repairConfirmationModal';
import { createRepairVault } from '../../fixtures/repairVault';
import { createDetectionContext } from '../../../src/core/detection/context';
import { createGraphView } from '../../../src/core/detection/graphView';
import { runDetection } from '../../../src/core/detection/registry';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { buildScenario, type DetectionScenario } from '../../fixtures/detectionScenarios';

describe('adjust: accepted +10% / ignored -10% per kind', () => {
	it('multiplies an accepted kind by 1.1 and an ignored kind by 0.9', () => {
		expect(adjust('add-reciprocal', 'accepted', {})).toEqual({ 'add-reciprocal': 1.1 });
		expect(adjust('add-reciprocal', 'ignored', {})).toEqual({ 'add-reciprocal': 0.9 });
	});

	it('compounds on the current weight and leaves sibling kinds untouched', () => {
		const once = adjust('add-reciprocal', 'accepted', { 'create-moc': 1.5 });
		expect(once['create-moc']).toBe(1.5);
		expect(once['add-reciprocal']).toBe(1.1);
		const twice = adjust('add-reciprocal', 'accepted', once);
		expect(twice['add-reciprocal']).toBeCloseTo(1.21, 10);
	});

	it('does not mutate the input record', () => {
		const input = { 'add-reciprocal': 1.1 };
		adjust('add-reciprocal', 'accepted', input);
		expect(input).toEqual({ 'add-reciprocal': 1.1 });
	});

	it('saturates at the [0.1, 2.0] clamp and never exceeds it', () => {
		let weights: ReturnType<typeof adjust> = {};
		for (let i = 0; i < 40; i += 1) weights = adjust('add-reciprocal', 'accepted', weights);
		expect(weights['add-reciprocal']).toBe(2);
		for (let i = 0; i < 40; i += 1) weights = adjust('add-reciprocal', 'ignored', weights);
		expect(weights['add-reciprocal']).toBe(0.1);
	});

	it('drops the entry when the adjusted weight returns to exactly 1.0 (sparse record)', () => {
		// (1/1.1) * 1.1 is exactly 1 in IEEE-754, so the round trip lands on the default.
		const restored = adjust('add-reciprocal', 'accepted', { 'add-reciprocal': 1 / 1.1 });
		expect(restored).toEqual({});
	});
});

describe('clampWeight bounds', () => {
	it('clamps into [0.1, 2.0] and keeps interior values', () => {
		expect(clampWeight(5)).toBe(2);
		expect(clampWeight(0)).toBe(0.1);
		expect(clampWeight(-3)).toBe(0.1);
		expect(clampWeight(1.5)).toBe(1.5);
		expect(clampWeight(0.1)).toBe(0.1);
		expect(clampWeight(2)).toBe(2);
	});

	it('treats a non-finite weight as the neutral default', () => {
		expect(clampWeight(Number.NaN)).toBe(1);
		expect(clampWeight(Number.POSITIVE_INFINITY)).toBe(1);
	});
});

describe('canonicalizeLearnedWeights: sparse, bounded, per-entry tolerant', () => {
	it('drops entries equal to 1.0 and keeps non-default entries', () => {
		expect(canonicalizeLearnedWeights({ 'add-reciprocal': 1, 'create-moc': 1.1 })).toEqual({
			'create-moc': 1.1,
		});
	});

	it('clamps out-of-range entries instead of dropping them', () => {
		expect(canonicalizeLearnedWeights({ 'add-reciprocal': 5, 'create-moc': 0 })).toEqual({
			'add-reciprocal': 2,
			'create-moc': 0.1,
		});
	});

	it('rejects non-finite and non-numeric entries per entry, keeping siblings', () => {
		const result = canonicalizeLearnedWeights({
			'add-reciprocal': Number.NaN,
			'create-moc': Number.POSITIVE_INFINITY,
			'break-cycle': 'high',
			'split-moc': null,
			'triple-relink': 1.4,
		});
		expect(result).toEqual({ 'triple-relink': 1.4 });
	});

	it('drops unknown kinds and normalizes non-object input to the empty record', () => {
		expect(canonicalizeLearnedWeights({ 'not-a-kind': 1.5, 'create-moc': 0.8 })).toEqual({
			'create-moc': 0.8,
		});
		expect(canonicalizeLearnedWeights(null)).toEqual({});
		expect(canonicalizeLearnedWeights(undefined)).toEqual({});
		expect(canonicalizeLearnedWeights('weights')).toEqual({});
		expect(canonicalizeLearnedWeights([1.1])).toEqual({});
		expect(canonicalizeLearnedWeights(42)).toEqual({});
	});
});

describe('applyWeight / learnedWeightFor at scoring time', () => {
	it('multiplies confidence by the kind weight, defaulting to 1', () => {
		expect(applyWeight(0.5, 'add-reciprocal', { 'add-reciprocal': 1.1 })).toBeCloseTo(0.55, 10);
		expect(applyWeight(0.5, 'add-reciprocal', {})).toBe(0.5);
		expect(applyWeight(0.5, 'create-moc', { 'add-reciprocal': 2 })).toBe(0.5);
	});

	it('ignores a poisoned (non-finite) stored weight instead of propagating it', () => {
		expect(learnedWeightFor('add-reciprocal', { 'add-reciprocal': Number.NaN })).toBe(1);
		expect(applyWeight(0.5, 'add-reciprocal', { 'add-reciprocal': Number.NaN })).toBe(0.5);
	});
});

describe('settings schema learnedWeights leaf (per-entry tolerance)', () => {
	it('defaults to the sparse empty record', () => {
		expect(DEFAULT_SETTINGS.repair.learnedWeights).toEqual({});
		expect(settingsSchema.parse({}).repair.learnedWeights).toEqual({});
	});

	it('keeps finite numeric entries clamped, drops junk and 1.0 entries, keeps siblings and sections', () => {
		const result = settingsSchema.parse({
			ai: { provider: 'openai' },
			repair: {
				ignoredPairs: [{ pair: 'a.md|b.md', addedAt: 3 }],
				learnedWeights: {
					'add-reciprocal': 1.1,
					'create-moc': Number.NaN,
					'break-cycle': 5,
					'split-moc': 1,
					'choose-branch': 'high',
				},
			},
		});
		expect(result.repair.learnedWeights).toEqual({ 'add-reciprocal': 1.1, 'break-cycle': 2 });
		expect(result.repair.ignoredPairs).toEqual([{ pair: 'a.md|b.md', addedAt: 3 }]);
		expect(result.ai.provider).toBe('openai');
	});

	it('normalizes a non-object learnedWeights to the empty record without discarding the file', () => {
		for (const bogus of ['bogus', 42, [1.1], null]) {
			const result = settingsSchema.parse({ repair: { learnedWeights: bogus } });
			expect(result.repair.learnedWeights).toEqual({});
			expect(result.repair.ignoredPairs).toEqual([]);
		}
	});
});

/** In-memory learning port: records every feedback call and applies the pure adjust. */
class FakeLearning {
	records: [SuggestionKind, LearningDirection][] = [];
	failRecord = false;

	constructor(private current: Record<string, number>) {}

	weights(): LearnedWeights {
		return { ...this.current };
	}

	async record(kind: SuggestionKind, direction: LearningDirection): Promise<void> {
		if (this.failRecord) throw new Error('learning store unavailable');
		this.records.push([kind, direction]);
		this.current = adjust(kind, direction, this.current);
	}
}

function createLearningHarness(preset: Record<string, number> = {}) {
	const fixture = createRepairVault();
	const memento = new InMemoryMemento();
	const history = new SessionHistory();
	const executor = new RepairExecutor({
		queue: new SerialQueue(),
		memento,
		history,
		vault: fixture.vault,
		now: () => 42,
	});
	const learning = new FakeLearning(preset);
	const service = new RepairService({
		executor,
		planner: async (suggestion: Suggestion) => planForSuggestion(suggestion, {}, {}),
		memento,
		history,
		ignore: { add: vi.fn(async () => undefined), has: () => false },
		edges: () => [],
		index: { whenIdle: async () => undefined },
		files: () => fixture.app.vault.getMarkdownFiles().map((file) => file.path),
		now: () => 42,
		learning,
	});
	return { fixture, service, learning, history };
}

const reciprocal = (from: string, to: string): Suggestion => ({
	kind: 'add-reciprocal',
	payload: { from, to },
});

const tokenFor = (planId: string): ConfirmationToken => ({ confirmedByUser: true, planId });

function batchInput(suggestion: Suggestion, confidence: number): BatchItemInput {
	const finding: Finding = {
		id: `finding-${suggestion.kind}`,
		kind: 'missing-reciprocal',
		confidence,
		notes: [],
		explanation: 'test finding',
		suggestion,
	};
	return { suggestion, finding };
}

describe('feedback ingestion at the three service points (REP-12)', () => {
	it('records accepted(kind) once on a single apply success, and nothing on a refused apply', async () => {
		const harness = createLearningHarness();
		const reviewed = await harness.service.review(reciprocal('A.md', 'B.md'));
		expect(reviewed.ok).toBe(true);
		if (!reviewed.ok) return;
		const refused = await harness.service.apply(reviewed.value, {} as ConfirmationToken);
		expect(refused.ok).toBe(false);
		expect(harness.learning.records).toEqual([]);

		const applied = await harness.service.apply(reviewed.value, tokenFor(reviewed.value.id));
		expect(applied.ok).toBe(true);
		expect(harness.learning.records).toEqual([['add-reciprocal', 'accepted']]);
		expect(harness.learning.weights()).toEqual({ 'add-reciprocal': 1.1 });
	});

	it('records accepted(kind) once per applied batch item and nothing for skipped items', async () => {
		const harness = createLearningHarness();
		const prepared = await harness.service.prepareBatch([
			batchInput(reciprocal('A.md', 'B.md'), 0.95),
			batchInput(reciprocal('B.md', 'C.md'), 0.5),
		]);
		expect(prepared.items.map((item) => item.state)).toEqual(['pending', 'skipped']);
		const executed = await harness.service.executeBatch(prepared, tokenFor(prepared.plan.id));
		expect(executed.ok).toBe(true);
		if (!executed.ok) return;
		expect(executed.value.items.map((item) => item.state)).toEqual(['applied', 'skipped']);
		expect(harness.learning.records).toEqual([['add-reciprocal', 'accepted']]);
	});

	it('records ignored(kind) from ignorePair only when a kind is passed; pair-only callers are unaffected', async () => {
		const harness = createLearningHarness();
		const withKind = await harness.service.ignorePair('A.md', 'B.md', 'split-moc');
		expect(withKind.ok).toBe(true);
		expect(harness.learning.records).toEqual([['split-moc', 'ignored']]);

		const pairOnly = await harness.service.ignorePair('A.md', 'C.md');
		expect(pairOnly.ok).toBe(true);
		expect(harness.learning.records).toEqual([['split-moc', 'ignored']]);

		const selfPair = await harness.service.ignorePair('A.md', 'A.md', 'split-moc');
		expect(selfPair.ok).toBe(false);
		expect(harness.learning.records).toEqual([['split-moc', 'ignored']]);
	});

	it('never lets a learning-store failure fail an applied repair', async () => {
		const harness = createLearningHarness();
		harness.learning.failRecord = true;
		const reviewed = await harness.service.review(reciprocal('A.md', 'B.md'));
		expect(reviewed.ok).toBe(true);
		if (!reviewed.ok) return;
		const applied = await harness.service.apply(reviewed.value, tokenFor(reviewed.value.id));
		expect(applied.ok).toBe(true);
		const ignored = await harness.service.ignorePair('A.md', 'B.md', 'split-moc');
		expect(ignored.ok).toBe(true);
	});
});

describe('weights apply at the batch gate only (advisory, after max(finding, edge))', () => {
	it('promotes a below-threshold finding past the gate when the learned weight lifts it', () => {
		const input = batchInput(reciprocal('A.md', 'B.md'), 0.75);
		const unweighted = evaluateBatchGate(input, {});
		expect(unweighted.eligible).toBe(false);
		const weighted = evaluateBatchGate(input, {
			learnedWeights: { 'add-reciprocal': 1.1 },
		});
		expect(weighted.eligible).toBe(true);
		expect(weighted.effective.value).toBeCloseTo(0.825, 10);
		expect(weighted.effective.detail).toContain('learned weight');
	});

	it('demotes a passing finding below the gate under a low learned weight', () => {
		const input = batchInput(reciprocal('A.md', 'B.md'), 0.85);
		const weighted = evaluateBatchGate(input, {
			learnedWeights: { 'add-reciprocal': 0.9 },
		});
		expect(weighted.eligible).toBe(false);
		expect(weighted.effective.value).toBeCloseTo(0.765, 10);
	});

	it('never promotes a destructive kind past the confirmation requirement', () => {
		const input = batchInput({ kind: 'break-cycle', payload: { note: 'A.md' } }, 0.5);
		const weighted = evaluateBatchGate(input, {
			learnedWeights: { 'break-cycle': 2 },
		});
		expect(weighted.effective.value).toBe(1);
		expect(weighted.eligible).toBe(true);
		expect(weighted.destructive).toBe(true);
	});

	it('prepareBatch reads the live port weights: populated weights change eligibility, empty do not', async () => {
		const populated = createLearningHarness({ 'add-reciprocal': 1.1 });
		const lifted = await populated.service.prepareBatch([
			batchInput(reciprocal('A.md', 'B.md'), 0.75),
		]);
		expect(lifted.items[0]?.state).toBe('pending');

		const empty = createLearningHarness();
		const gated = await empty.service.prepareBatch([batchInput(reciprocal('A.md', 'B.md'), 0.75)]);
		expect(gated.items[0]?.state).toBe('skipped');
		expect(gated.items[0]?.reason).toContain('below-threshold');
	});
});

describe('determinism pin (P8-2): detectors never see weights', () => {
	function stateFromScenario(scenario: DetectionScenario): AnalysisState {
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [...scenario.facts.keys()].map((path) => ({
				path,
				edges: [...(scenario.edges.get(path) ?? [])],
			})),
			deletes: [],
		});
		return state;
	}

	it('detector output over a fixed fixture is deep-equal with weights {} vs populated', () => {
		const run = () =>
			runDetection(
				createDetectionContext({
					graph: createGraphView(stateFromScenario(buildScenario('orphan-positive'))),
					options: {},
					now: 1,
				}),
			);
		const before = run();
		// Populate a weights record in between: only scoring-time copies change.
		const populated = adjust('add-reciprocal', 'accepted', { 'create-moc': 0.9 });
		expect(populated).toEqual({ 'add-reciprocal': 1.1, 'create-moc': 0.9 });
		const after = run();
		expect(after).toEqual(before);
		expect(before.findings.length).toBeGreaterThan(0);
	});
});

describe('learning reset audit line (W-03-1 pinned shape)', () => {
	it('noteLearningReset appends exactly one non-vault audit entry per reset, visible in history()', async () => {
		const harness = createLearningHarness({ 'add-reciprocal': 1.1 });
		harness.service.noteLearningReset(1234);
		harness.service.noteLearningReset(5678);
		const session = harness.history.list();
		expect(session).toEqual([
			{
				batchId: 'learning-reset',
				state: 'applied',
				at: 1234,
				reason: { suggestionKind: 'learning-reset' },
				files: [],
				message: 'Learned suggestion weights reset',
			},
			{
				batchId: 'learning-reset',
				state: 'applied',
				at: 5678,
				reason: { suggestionKind: 'learning-reset' },
				files: [],
				message: 'Learned suggestion weights reset',
			},
		]);
		const surface = await harness.service.history();
		expect(surface.session).toEqual(session);
		// No memento batch backs an audit line: session-only, never persisted as a batch.
		expect(surface.persisted).toEqual([]);
	});
});
