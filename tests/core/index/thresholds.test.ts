import { describe, expect, it } from 'vitest';
import { batchSizeFor } from '../../../src/core/index/thresholds';

describe('batchSizeFor', () => {
	it('returns the floor for 1k nodes', () => {
		expect(batchSizeFor(1000)).toBe(50);
	});

	it('returns the floor for 10k nodes', () => {
		expect(batchSizeFor(10_000)).toBe(50);
	});

	it('returns the cap for 100k nodes', () => {
		expect(batchSizeFor(100_000)).toBe(500);
	});

	it('returns the floor for an empty vault', () => {
		expect(batchSizeFor(0)).toBe(50);
	});

	it('honours a custom maximum', () => {
		expect(batchSizeFor(100_000, 100)).toBe(100);
	});

	it('is monotonic non-decreasing over a sampled range', () => {
		let previous = 0;
		for (let noteCount = 0; noteCount <= 100_000; noteCount += 1000) {
			const current = batchSizeFor(noteCount);
			expect(current).toBeGreaterThanOrEqual(previous);
			previous = current;
		}
	});

	it('clamps a negative count to the floor', () => {
		expect(batchSizeFor(-1)).toBe(50);
	});

	it('clamps a non-finite count to the floor', () => {
		expect(batchSizeFor(Number.NaN)).toBe(50);
	});
});
