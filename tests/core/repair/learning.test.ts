import { describe, expect, it } from 'vitest';
import {
	adjust,
	applyWeight,
	canonicalizeLearnedWeights,
	clampWeight,
	learnedWeightFor,
} from '../../../src/core/repair/learning';
import { settingsSchema } from '../../../src/model/schemas';
import { DEFAULT_SETTINGS } from '../../../src/types';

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
