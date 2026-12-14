import { describe, expect, it } from 'vitest';
import {
	adamicAdarIndex,
	jaccardIndex,
	resourceAllocationIndex,
} from '../../../src/core/analysis/similarity';

/**
 * similarity.test.ts - the three neighbour-set indices: known-answer values,
 * symmetry for all three, and finiteness on every edge case (empty sets, a
 * degree-1 common neighbour, a missing degree entry).
 */

/** The code-unit intersection of two neighbour lists, computed independently of the kernel. */
function intersection(a: readonly string[], b: readonly string[]): string[] {
	return a.filter((path) => b.includes(path));
}

/** A degree map from [path, degree] pairs. */
function degrees(entries: readonly (readonly [string, number])[]): Map<string, number> {
	return new Map(entries);
}

describe('jaccardIndex', () => {
	const a = ['a.md', 'b.md', 'c.md'];
	const b = ['b.md', 'c.md', 'd.md'];

	it('is 1 for identical neighbour sets', () => {
		expect(jaccardIndex(a, a)).toBe(1);
	});

	it('is 0 for disjoint sets', () => {
		expect(jaccardIndex(['a.md'], ['b.md'])).toBe(0);
	});

	it('is 0, not NaN, for two empty sets', () => {
		const value = jaccardIndex([], []);
		expect(value).toBe(0);
		expect(Number.isFinite(value)).toBe(true);
	});

	it('is the intersection over the union on overlapping sets', () => {
		expect(jaccardIndex(a, b)).toBeCloseTo(2 / 4, 12);
		expect(jaccardIndex(['a.md', 'b.md'], ['b.md', 'c.md', 'd.md'])).toBeCloseTo(1 / 4, 12);
	});

	it('is symmetric for every test pair', () => {
		const pairs: [string[], string[]][] = [
			[a, b],
			[a, []],
			[[], b],
			[['x.md'], ['x.md']],
		];
		for (const [left, right] of pairs) {
			expect(jaccardIndex(left, right)).toBe(jaccardIndex(right, left));
		}
	});
});

describe('adamicAdarIndex', () => {
	it('contributes 1 / ln 2 for a common neighbour of degree 2', () => {
		const value = adamicAdarIndex(['z.md'], degrees([['z.md', 2]]));
		expect(value).toBeCloseTo(1 / Math.LN2, 12);
		expect(Number.isFinite(value)).toBe(true);
	});

	it('skips a common neighbour of degree 1 so the score stays finite', () => {
		const value = adamicAdarIndex(['leaf.md'], degrees([['leaf.md', 1]]));
		expect(value).toBe(0);
		expect(Number.isFinite(value)).toBe(true);
	});

	it('sums over several common neighbours with a degree-1 among them', () => {
		const value = adamicAdarIndex(
			['z2.md', 'z3.md', 'leaf.md'],
			degrees([
				['z2.md', 2],
				['z3.md', 3],
				['leaf.md', 1],
			]),
		);
		expect(value).toBeCloseTo(1 / Math.LN2 + 1 / Math.log(3), 12);
		expect(Number.isFinite(value)).toBe(true);
	});

	it('scores 0 when there is no common neighbour', () => {
		expect(adamicAdarIndex([], degrees([['z.md', 2]]))).toBe(0);
	});

	it('is symmetric: the intersection order never matters', () => {
		const left = ['a.md', 'b.md', 'c.md'];
		const right = ['b.md', 'c.md'];
		const degree = degrees([
			['a.md', 5],
			['b.md', 2],
			['c.md', 3],
		]);
		expect(adamicAdarIndex(intersection(left, right), degree)).toBe(
			adamicAdarIndex(intersection(right, left), degree),
		);
	});
});

describe('resourceAllocationIndex', () => {
	it('contributes 0.5 for a common neighbour of degree 2 and 1 for degree 1', () => {
		const degree = degrees([
			['two.md', 2],
			['one.md', 1],
		]);
		expect(resourceAllocationIndex(['two.md'], degree)).toBe(0.5);
		expect(resourceAllocationIndex(['one.md'], degree)).toBe(1);
	});

	it('sums over several common neighbours', () => {
		const degree = degrees([
			['z2.md', 2],
			['z4.md', 4],
		]);
		expect(resourceAllocationIndex(['z2.md', 'z4.md'], degree)).toBeCloseTo(0.5 + 0.25, 12);
	});

	it('scores 0 when there is no common neighbour', () => {
		expect(resourceAllocationIndex([], degrees([['z.md', 2]]))).toBe(0);
	});

	it('contributes nothing for a missing degree entry instead of dividing by zero', () => {
		const value = resourceAllocationIndex(['ghost.md'], degrees([]));
		expect(value).toBe(0);
		expect(Number.isFinite(value)).toBe(true);
	});

	it('is symmetric: the intersection order never matters', () => {
		const left = ['a.md', 'b.md', 'c.md'];
		const right = ['b.md', 'c.md'];
		const degree = degrees([
			['a.md', 5],
			['b.md', 2],
			['c.md', 3],
		]);
		expect(resourceAllocationIndex(intersection(left, right), degree)).toBe(
			resourceAllocationIndex(intersection(right, left), degree),
		);
	});
});
