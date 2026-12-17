import { describe, expect, it } from 'vitest';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import { THREE_D_CONSTANTS } from '../../../src/ui/3d/constants';
import { collectGhosts, placeGhosts } from '../../../src/ui/3d/ghosts';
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

	it('honors injected edge color constants', () => {
		const edgeColor = {
			kindBases: {
				explicit: { r: 0, g: 0, b: 1 },
				semantic: { r: 0, g: 1, b: 0 },
				inferred: { r: 1, g: 0, b: 0 },
				ai_generated: { r: 1, g: 1, b: 0 },
			},
			minLightness: 0.5,
			maxLightness: 0.5,
		};

		expect(defaultEdgeColor('explicit', 0.25, edgeColor)).toEqual({ r: 0, g: 0, b: 1 });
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

function contrast(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }): number {
	const first = luminance(a);
	const second = luminance(b);
	return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

describe('palette contrast', () => {
	it('keeps every ranked, tail and ghost color readable against the dark scene background', () => {
		const palette = THREE_D_CONSTANTS.palette;
		for (const color of [...palette.okabeIto, palette.neutralTail, palette.ghost]) {
			expect(contrast(color, palette.background)).toBeGreaterThanOrEqual(3);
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

function danglingEdge(
	source: string,
	linktext: string,
	unresolvedKind: 'doc' | 'file' | 'external' = 'doc',
): TypedEdge {
	return {
		source,
		target: null,
		kind: 'explicit',
		confidence: 1,
		linktext,
		provenance: 'body',
		resolved: false,
		unresolvedKind,
	};
}

function resolvedEdge(source: string, target: string): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target.replace(/\.md$/, ''),
		provenance: 'body',
		resolved: true,
	};
}

function makeView(edgesBySource: Readonly<Record<string, readonly TypedEdge[]>>): GraphView {
	const noteEdges = new Map<string, readonly TypedEdge[]>(Object.entries(edgesBySource));
	const outAdjacency = new Map<string, Set<string>>();
	const inAdjacency = new Map<string, Set<string>>();
	for (const [source, edges] of noteEdges) {
		const outgoing = new Set<string>();
		for (const edge of edges) {
			if (edge.target === null) continue;
			outgoing.add(edge.target);
			const incoming = inAdjacency.get(edge.target) ?? new Set<string>();
			incoming.add(source);
			inAdjacency.set(edge.target, incoming);
		}
		outAdjacency.set(source, outgoing);
	}
	// A target only materializes in the view when it is a registered note.
	for (const edges of [...noteEdges.values()]) {
		for (const edge of edges) {
			if (edge.target !== null && !noteEdges.has(edge.target)) noteEdges.set(edge.target, []);
		}
	}
	return createGraphView({ noteEdges, outAdjacency, inAdjacency });
}

describe('collectGhosts', () => {
	it('collapses dangling edges that share a linktext into one ghost with sorted sources', () => {
		const view = makeView({
			'b.md': [danglingEdge('b.md', 'Missing')],
			'a.md': [danglingEdge('a.md', 'Missing'), danglingEdge('a.md', 'Missing', 'doc')],
		});

		const ghosts = collectGhosts(view);

		expect(ghosts).toHaveLength(1);
		expect(ghosts[0]!.linktext).toBe('Missing');
		expect(ghosts[0]!.sources).toEqual(['a.md', 'b.md']);
	});

	it('excludes external targets and tags doc and file ghosts', () => {
		const view = makeView({
			'a.md': [
				danglingEdge('a.md', 'https://example.com', 'external'),
				danglingEdge('a.md', 'Missing doc'),
				danglingEdge('a.md', 'diagram.png', 'file'),
			],
		});

		const ghosts = collectGhosts(view);

		expect(ghosts.map((ghost) => ghost.linktext)).toEqual(['Missing doc', 'diagram.png']);
		expect(ghosts.find((ghost) => ghost.linktext === 'diagram.png')!.kind).toBe('file');
	});

	it('orders ghosts by linktext code units and caps the list', () => {
		const view = makeView({
			'a.md': ['zeta', 'alpha', 'beta'].map((linktext) => danglingEdge('a.md', linktext)),
		});

		expect(collectGhosts(view).map((ghost) => ghost.linktext)).toEqual(['alpha', 'beta', 'zeta']);
		expect(collectGhosts(view, 2).map((ghost) => ghost.linktext)).toEqual(['alpha', 'beta']);
		expect(collectGhosts(view, 0)).toHaveLength(0);
	});

	it('ignores resolved edges and self-links and returns a frozen empty list for an empty graph', () => {
		const view = makeView({
			'a.md': [
				resolvedEdge('a.md', 'a.md'),
				resolvedEdge('a.md', 'b.md'),
				danglingEdge('a.md', 'a'),
			],
		});

		expect(collectGhosts(view)).toHaveLength(0);

		const empty = collectGhosts(makeView({}));
		expect(empty).toHaveLength(0);
		expect(Object.isFrozen(empty)).toBe(true);
	});
});

describe('placeGhosts', () => {
	it('places each ghost at its sources centroid, skipping ghosts with no finite position', () => {
		const view = makeView({
			'a.md': [danglingEdge('a.md', 'Shared')],
			'b.md': [danglingEdge('b.md', 'Shared'), danglingEdge('b.md', 'Lonely')],
			'c.md': [danglingEdge('c.md', 'Unplaced')],
			'd.md': [danglingEdge('d.md', 'NonFinite')],
		});
		const ghosts = collectGhosts(view);
		const positions = new Map<string, readonly [number, number, number]>([
			['a.md', [0, 2, 0]],
			['b.md', [2, 4, 0]],
			['d.md', [Number.NaN, 0, 0]],
		]);

		const placed = placeGhosts(ghosts, (path) => positions.get(path));

		expect(placed.get('Shared')).toEqual([1, 3, 0]);
		expect(placed.get('Lonely')).toEqual([2, 4, 0]);
		expect(placed.has('Unplaced')).toBe(false);
		expect(placed.has('NonFinite')).toBe(false);
		for (const position of placed.values()) {
			expect(position.every(Number.isFinite)).toBe(true);
		}
		expect([...placeGhosts(ghosts, (path) => positions.get(path))]).toEqual([...placed]);
	});
});
