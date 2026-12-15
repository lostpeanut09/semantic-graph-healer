import { describe, expect, it, vi } from 'vitest';
import { compareCodeUnits } from '../../../src/core/detection/id';
import type { Suggestion, SuggestionKind } from '../../../src/core/detection/types';
import {
	REPAIR_PLANNERS,
	linktextForPath,
	planForSuggestion,
} from '../../../src/core/repair/planner';
import { nextRepairId, repairPlanSchema } from '../../../src/core/repair/repairPlan';

/** One valid suggestion per registered kind; a later kind adds its sample here. */
const SAMPLES: Partial<Record<SuggestionKind, Suggestion>> = {
	'add-reciprocal': { kind: 'add-reciprocal', payload: { from: 'notes/A.md', to: 'notes/B.md' } },
};

describe('planForSuggestion', () => {
	it('turns an add-reciprocal suggestion into one append-link step', async () => {
		const result = await planForSuggestion({
			kind: 'add-reciprocal',
			payload: { from: 'A.md', to: 'B.md' },
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.reason.suggestionKind).toBe('add-reciprocal');
		expect(result.value.steps).toEqual([
			{ kind: 'append-link', file: 'A.md', linktext: 'B' },
		]);
	});

	it('honours injected ids so tests and history entries are deterministic', async () => {
		const result = await planForSuggestion(
			{ kind: 'add-reciprocal', payload: { from: 'A.md', to: 'B.md' } },
			{ id: 'plan-fixed', batchId: 'batch-fixed' },
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toMatchObject({ id: 'plan-fixed', batchId: 'batch-fixed' });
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

	it('rejects a triple-relink suggestion when its dependencies are not provided', async () => {
		const result = await planForSuggestion({
			kind: 'triple-relink',
			payload: { source: 'A.md', middle: 'B.md', target: 'C.md' },
		});

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unknown_suggestion');
	});
});

describe('REPAIR_PLANNERS', () => {
	it('registers each kind exactly once and is frozen', () => {
		const kinds = REPAIR_PLANNERS.map((planner) => planner.kind);
		expect(new Set(kinds).size).toBe(kinds.length);
		expect(Object.isFrozen(REPAIR_PLANNERS)).toBe(true);
	});

	it('returns a schema-valid plan with code-unit-ordered steps for every registered kind', async () => {
		for (const planner of REPAIR_PLANNERS) {
			const sample = SAMPLES[planner.kind];
			if (sample === undefined) continue;
			const result = await planForSuggestion(sample);
			expect(result.ok).toBe(true);
			if (!result.ok) continue;
			expect(repairPlanSchema.safeParse(result.value).success).toBe(true);
			const files = result.value.steps.map((step) => step.file);
			expect(files).toEqual([...files].sort(compareCodeUnits));
		}
	});
});

describe('nextRepairId', () => {
	it('stays unique across a simulated session restart, when the counter resets', async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(1_000);
			vi.resetModules();
			const firstSession = await import('../../../src/core/repair/repairPlan');
			const first = firstSession.nextRepairId('batch');

			// A restart: fresh module state (counter back to zero), later wall clock.
			vi.setSystemTime(2_000);
			vi.resetModules();
			const secondSession = await import('../../../src/core/repair/repairPlan');
			const second = secondSession.nextRepairId('batch');

			expect(first).not.toBe(second);
			expect(nextRepairId('batch')).toBeTypeOf('string');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('linktextForPath', () => {
	it('drops the markdown extension and a leading ./ but keeps folders', () => {
		expect(linktextForPath('./notes/B.md')).toBe('notes/B');
		expect(linktextForPath('B')).toBe('B');
	});
});
