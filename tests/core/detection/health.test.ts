import { describe, expect, it } from 'vitest';
import { computeHealth, densityBandFor, densityOf, type HealthInput } from '../../../src/core/detection/health';

/**
 * health.test.ts - DET-16: the four clamped axes, their rounding, and the
 * density bands asserted exactly at each threshold and ± epsilon (Pitfall 13).
 */

const DAY = 86_400_000;

/** A fully neutral health input: no orphans, no broken links, some edges. */
function healthInput(overrides: Partial<HealthInput> = {}): HealthInput {
	return {
		notes: 10,
		orphans: 0,
		brokenLinks: 0,
		logicalEdges: 20,
		taggedNotes: 0,
		hubIncidentEdges: 0,
		now: 0,
		lastMetadataEventAt: null,
		analyzedAt: null,
		...overrides,
	};
}

describe('densityOf', () => {
	it('is 0 for an empty or single-note graph and 1 for a complete two-note graph', () => {
		expect(densityOf(0, 0)).toBe(0);
		expect(densityOf(1, 5)).toBe(0);
		expect(densityOf(2, 2)).toBe(1);
	});

	it('rounds to three decimals', () => {
		expect(densityOf(3, 1)).toBe(0.167);
	});
});

describe('densityBandFor', () => {
	const id = (value: number): string => densityBandFor(value).id;

	it('returns the first band whose max exceeds the density', () => {
		expect(id(0)).toBe('sparse');
		expect(id(0.0004)).toBe('sparse');
		expect(id(0.0006)).toBe('typical');
		expect(id(0.0049)).toBe('typical');
		expect(id(0.0051)).toBe('dense');
		expect(id(0.0199)).toBe('dense');
	});

	it('puts a value exactly on a band max into the next band', () => {
		expect(id(0.0005)).toBe('typical');
		expect(id(0.005)).toBe('dense');
		expect(id(0.02)).toBe('hyperlinked');
	});

	it('returns the last band above every threshold', () => {
		expect(id(1)).toBe('hyperlinked');
		expect(id(1_000_000)).toBe('hyperlinked');
	});
});

describe('computeHealth', () => {
	it('keeps connectivity and link integrity at 1 without orphans or broken links', () => {
		const health = computeHealth(healthInput({ logicalEdges: 5 }));
		expect(health.connectivity).toBe(1);
		expect(health.linkIntegrity).toBe(1);
	});

	it('clamps connectivity to 0 when every note is an orphan', () => {
		expect(computeHealth(healthInput({ notes: 10, orphans: 10 })).connectivity).toBe(0);
	});

	it('clamps link integrity to 0 when broken links dominate', () => {
		expect(computeHealth(healthInput({ logicalEdges: 10, brokenLinks: 100 })).linkIntegrity).toBe(0);
	});

	it('rounds every axis to three decimals', () => {
		expect(computeHealth(healthInput({ notes: 3, orphans: 1 })).connectivity).toBe(0.333);
	});

	it('decays freshness with age and clamps at 0 after the horizon', () => {
		expect(computeHealth(healthInput({ now: 0, analyzedAt: 0 })).freshness).toBe(1);
		expect(computeHealth(healthInput({ now: 45 * DAY, analyzedAt: 0 })).freshness).toBe(0.5);
		expect(computeHealth(healthInput({ now: 90 * DAY, analyzedAt: 0 })).freshness).toBe(0);
		expect(computeHealth(healthInput({ now: 120 * DAY, analyzedAt: 0 })).freshness).toBe(0);
	});

	it('takes the newer of the metadata event and the last analysis', () => {
		// The metadata event is 45 days newer than the analysis: age 0, not 45 days.
		const health = computeHealth(
			healthInput({ now: 45 * DAY, analyzedAt: 0, lastMetadataEventAt: 45 * DAY }),
		);
		expect(health.freshness).toBe(1);
	});

	it('treats both stamps null as age 0', () => {
		expect(computeHealth(healthInput({ now: 1000 * DAY })).freshness).toBe(1);
	});

	it('combines tag coverage and hub balance into structure', () => {
		expect(
			computeHealth(
				healthInput({ notes: 10, taggedNotes: 10, hubIncidentEdges: 0, logicalEdges: 10 }),
			).structure,
		).toBe(1);
		expect(
			computeHealth(
				healthInput({ notes: 10, taggedNotes: 0, hubIncidentEdges: 20, logicalEdges: 10 }),
			).structure,
		).toBe(0);
		expect(
			computeHealth(
				healthInput({ notes: 4, taggedNotes: 2, hubIncidentEdges: 10, logicalEdges: 10 }),
			).structure,
		).toBe(0.5);
	});

	it('reports the density band of the graph', () => {
		expect(computeHealth(healthInput({ notes: 2, logicalEdges: 2 })).densityBand).toBe('hyperlinked');
		expect(computeHealth(healthInput({ notes: 10, logicalEdges: 0 })).densityBand).toBe('sparse');
	});
});
