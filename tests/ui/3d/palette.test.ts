import { describe, expect, it } from 'vitest';
import { THREE_D_CONSTANTS } from '../../../src/ui/3d/constants';
import {
	communityColor,
	defaultEdgeColor,
	ghostColor,
	rankCommunities,
} from '../../../src/ui/3d/palette';

const OKABE_ITO = THREE_D_CONSTANTS.palette.okabeIto;

function rgbKey({ r, g, b }: { r: number; g: number; b: number }): string {
	return `${r},${g},${b}`;
}

/** WCAG relative luminance; monotonic in HSL lightness for a fixed hue/saturation. */
function luminance({ r, g, b }: { r: number; g: number; b: number }): number {
	const channel = (value: number): number =>
		value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

describe('rankCommunities', () => {
	it('orders communities by member count descending, ties by the smallest member path', () => {
		const partition = new Map<string, number | null>([
			['notes/b.md', 5],
			['notes/a.md', 5],
			['notes/d.md', 9],
			['notes/c.md', 2],
		]);

		const ranks = rankCommunities(partition);

		expect(ranks.get(5)).toBe(0);
		expect(ranks.get(2)).toBe(1);
		expect(ranks.get(9)).toBe(2);
	});

	it('yields the same rank map for the same partition in any Map insertion order', () => {
		const forward = new Map<string, number | null>([
			['e.md', 3],
			['a.md', 7],
			['d.md', 3],
			['c.md', 7],
			['b.md', 3],
		]);
		const reversed = new Map([...forward].reverse());

		const ranks = rankCommunities(forward);

		expect(ranks.get(3)).toBe(0);
		expect(ranks.get(7)).toBe(1);
		expect([...rankCommunities(reversed)]).toEqual([...ranks]);
	});
});

describe('communityColor', () => {
	it('maps the top eight ranks to Okabe-Ito in rank order and later ranks to the neutral tail', () => {
		const ranks = new Map<number, number>(
			OKABE_ITO.map((_, rank) => [100 + rank, rank] as const),
		);
		ranks.set(108, 8);

		for (let rank = 0; rank < OKABE_ITO.length; rank += 1) {
			expect(rgbKey(communityColor(100 + rank, ranks))).toBe(rgbKey(OKABE_ITO[rank]!));
		}
		expect(rgbKey(communityColor(108, ranks))).toBe(
			rgbKey(THREE_D_CONSTANTS.palette.neutralTail),
		);
		expect(new Set(OKABE_ITO.map(rgbKey)).size).toBe(OKABE_ITO.length);
	});

	it('maps null and unknown communities to the neutral tail and is total over any integer id', () => {
		const ranks = new Map<number, number>([[-1, 0]]);
		const tail = THREE_D_CONSTANTS.palette.neutralTail;

		expect(communityColor(null, ranks)).toEqual(tail);
		expect(communityColor(999, ranks)).toEqual(tail);
		expect(communityColor(Number.MAX_SAFE_INTEGER, new Map())).toEqual(tail);
		expect(communityColor(-1, ranks)).toEqual(OKABE_ITO[0]);
	});
});

describe('defaultEdgeColor', () => {
	it('gives each edge kind a distinct base color and lightens with confidence', () => {
		const kinds = ['explicit', 'semantic', 'inferred', 'ai_generated'] as const;

		const atHalf = kinds.map((kind) => rgbKey(defaultEdgeColor(kind, 0.5)));
		expect(new Set(atHalf).size).toBe(kinds.length);

		for (const kind of kinds) {
			expect(luminance(defaultEdgeColor(kind, 0.75))).toBeGreaterThan(
				luminance(defaultEdgeColor(kind, 0.25)),
			);
		}
	});

	it('clamps out-of-range and non-finite confidence into the lightness range', () => {
		expect(defaultEdgeColor('explicit', 4)).toEqual(defaultEdgeColor('explicit', 1));
		expect(defaultEdgeColor('explicit', -2)).toEqual(defaultEdgeColor('explicit', 0));
		for (const notFinite of [
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
		]) {
			expect(defaultEdgeColor('explicit', notFinite)).toEqual(
				defaultEdgeColor('explicit', 0),
			);
		}
	});
});

describe('palette output shape', () => {
	it('returns plain finite RGB triples from every palette function', () => {
		const colors = [
			communityColor(0, new Map([[0, 0]])),
			communityColor(null, new Map()),
			defaultEdgeColor('semantic', 0.42),
			ghostColor(),
		];

		for (const color of colors) {
			expect(Object.keys(color).sort()).toEqual(['b', 'g', 'r']);
			for (const value of Object.values(color)) {
				expect(typeof value).toBe('number');
				expect(Number.isFinite(value)).toBe(true);
			}
		}
	});
});
