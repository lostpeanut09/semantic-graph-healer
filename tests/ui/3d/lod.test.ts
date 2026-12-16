import { describe, expect, it } from 'vitest';
import { THREE_D_CONSTANTS, type LodConstants } from '../../../src/ui/3d/constants';
import { selectTier, type LodCounts, type LodTier } from '../../../src/ui/3d/lod';

const LOD = THREE_D_CONSTANTS.lod;

function counts(nodeCount: number, edgeCount = 0): LodCounts {
	return { nodeCount, edgeCount };
}

/** Shrunk or widened constants, so no test depends on the shipped numbers. */
function withConstants(overrides: Partial<LodConstants>): LodConstants {
	return { ...LOD, ...overrides };
}

/** Runs a count sequence through selectTier and returns how often the tier changed. */
function tierChanges(sequence: readonly number[], start: LodTier | null = null): number {
	let previous = start;
	let changes = 0;
	for (const nodeCount of sequence) {
		const tier = selectTier(counts(nodeCount), previous);
		if (previous !== null && tier !== previous) changes += 1;
		previous = tier;
	}
	return changes;
}

describe('selectTier', () => {
	it('switches at the exact thresholds when there is no previous tier', () => {
		expect(selectTier(counts(LOD.fullMaxNodes), null)).toBe('full');
		expect(selectTier(counts(LOD.fullMaxNodes + 1), null)).toBe('reduced');
		expect(selectTier(counts(LOD.reducedMaxNodes), null)).toBe('reduced');
		expect(selectTier(counts(LOD.reducedMaxNodes + 1), null)).toBe('aggregated');
	});

	it('stays in a tier inside the hysteresis margin and leaves only past it', () => {
		const up = LOD.fullMaxNodes * (1 + LOD.hysteresisRatio);
		const down = LOD.fullMaxNodes * (1 - LOD.hysteresisRatio);

		expect(selectTier(counts(LOD.fullMaxNodes + 100), 'full')).toBe('full');
		expect(selectTier(counts(up), 'full')).toBe('full');
		expect(selectTier(counts(up + 1), 'full')).toBe('reduced');
		expect(selectTier(counts(LOD.fullMaxNodes - 100), 'reduced')).toBe('reduced');
		expect(selectTier(counts(down), 'reduced')).toBe('reduced');
		expect(selectTier(counts(down - 1), 'reduced')).toBe('full');
	});

	it('crosses several tiers at once when the count jumps far past them', () => {
		expect(selectTier(counts(LOD.reducedMaxNodes * 2), 'full')).toBe('aggregated');
		expect(selectTier(counts(0), 'aggregated')).toBe('full');
	});

	it('changes tier at most once while the count jitters around a threshold', () => {
		const up = LOD.fullMaxNodes * (1 + LOD.hysteresisRatio);

		expect(tierChanges([up - 1, up + 1, up - 1, up + 1, up - 1, up + 1], 'full')).toBeLessThanOrEqual(1);
		expect(
			tierChanges([LOD.fullMaxNodes - 1, LOD.fullMaxNodes + 1, LOD.fullMaxNodes - 1, LOD.fullMaxNodes + 1]),
		).toBeLessThanOrEqual(1);
	});

	it('coerces non-finite and negative counts to zero and never lands above full', () => {
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
			expect(selectTier(counts(bad), null)).toBe('full');
		}
		expect(selectTier(counts(Number.NaN, Number.NaN), 'aggregated')).toBe('full');
	});

	it('selects the aggregated tier for a 100k-node graph in a single call', () => {
		expect(selectTier(counts(100_000, 100_000), null)).toBe('aggregated');
	});

	it('reads every threshold and the margin from the injected constants', () => {
		const tiny = withConstants({ fullMaxNodes: 4, reducedMaxNodes: 8, hysteresisRatio: 0.5 });

		expect(selectTier(counts(4), null, tiny)).toBe('full');
		expect(selectTier(counts(5), null, tiny)).toBe('reduced');
		expect(selectTier(counts(9), null, tiny)).toBe('aggregated');
		expect(selectTier(counts(5), 'full', tiny)).toBe('full');
		expect(selectTier(counts(7), 'full', tiny)).toBe('reduced');
	});
});
