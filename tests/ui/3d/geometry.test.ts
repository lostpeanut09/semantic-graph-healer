import { describe, expect, it } from 'vitest';
import type { EdgeKind } from '../../../src/model/graph';
import { THREE_D_CONSTANTS } from '../../../src/ui/3d/constants';
import {
	aggregatesToVisualNodes,
	buildAggregateEdgeSegments,
	buildEdgeSegments,
	buildNodeInstances,
	communityCentroids,
	type EdgeBuffers,
	type NodeBuffers,
	type VisualEdge,
	type VisualNode,
} from '../../../src/ui/3d/geometry';
import type { AggregateNode } from '../../../src/ui/3d/lod';
import { communityColor, ghostColor, type EdgeColorFn } from '../../../src/ui/3d/palette';

const GEOMETRY = THREE_D_CONSTANTS.geometry;

const RANKS = new Map<number, number>([
	[7, 0],
	[3, 1],
]);

function node(overrides: Partial<VisualNode> & { path: string }): VisualNode {
	return { position: [0, 0, 0], degree: 0, community: null, ...overrides };
}

/** Translation of instance `index` out of the column-major matrix. */
function translationAt(buffers: NodeBuffers, index: number): [number, number, number] {
	const base = index * 16;
	return [buffers.matrices[base + 12]!, buffers.matrices[base + 13]!, buffers.matrices[base + 14]!];
}

/** The uniform diagonal scale of instance `index`. */
function scaleAt(buffers: NodeBuffers, index: number): number {
	return buffers.matrices[index * 16]!;
}

/** The RGB triple of instance `index`, as the buffer stores it. */
function colorAt(buffers: NodeBuffers, index: number): string {
	const base = index * 3;
	return `${buffers.colors[base]!},${buffers.colors[base + 1]!},${buffers.colors[base + 2]!}`;
}

/** The same key for an RGB triple that has not been through Float32 storage yet. */
function colorKey({ r, g, b }: { r: number; g: number; b: number }): string {
	return `${Math.fround(r)},${Math.fround(g)},${Math.fround(b)}`;
}

describe('buildNodeInstances', () => {
	it('writes one 16-float matrix and one 3-float color per positioned node', () => {
		const nodes = [
			node({ path: 'a.md', position: [1, 2, 3], degree: 1, community: 7 }),
			node({ path: 'b.md', position: [-4, 0.5, 2], degree: 4, community: 3 }),
			node({ path: 'c.md', position: [0, -2, 5], degree: 0, community: 99 }),
		];

		const buffers = buildNodeInstances(nodes, RANKS);

		expect(buffers.count).toBe(3);
		expect(buffers.matrices.length).toBe(48);
		expect(buffers.colors.length).toBe(9);

		nodes.forEach((input, index) => {
			expect(translationAt(buffers, index).join(',')).toBe(input.position!.join(','));
			const scale = scaleAt(buffers, index);
			expect(buffers.matrices[index * 16 + 5]).toBe(scale);
			expect(buffers.matrices[index * 16 + 10]).toBe(scale);
			expect(buffers.matrices[index * 16 + 15]).toBe(1);
			// Identity rotation: the off-diagonal entries stay zero.
			expect(buffers.matrices[index * 16 + 1]).toBe(0);
			expect(buffers.matrices[index * 16 + 4]).toBe(0);
		});

		const expected = [communityColor(7, RANKS), communityColor(3, RANKS), communityColor(99, RANKS)];
		expected.forEach((rgb, index) => {
			expect(colorAt(buffers, index)).toBe(colorKey(rgb));
		});
	});

	it('uses the injected palette for ranked, tail and ghost colors', () => {
		const palette = {
			...THREE_D_CONSTANTS.palette,
			okabeIto: [{ r: 1, g: 0, b: 0 }],
			neutralTail: { r: 0.1, g: 0.2, b: 0.3 },
			ghost: { r: 0.4, g: 0.5, b: 0.6 },
		};
		const nodes = [
			node({ path: 'ranked.md', position: [0, 0, 0], community: 7 }),
			node({ path: 'tail.md', position: [1, 0, 0], community: null }),
			node({ path: 'ghost', position: [2, 0, 0], community: null, ghost: true }),
		];

		const buffers = buildNodeInstances(nodes, RANKS, GEOMETRY, palette);

		expect(colorAt(buffers, 0)).toBe(colorKey(palette.okabeIto[0]!));
		expect(colorAt(buffers, 1)).toBe(colorKey(palette.neutralTail));
		expect(colorAt(buffers, 2)).toBe(colorKey(palette.ghost));
	});

	it('skips a node with no position instead of writing a matrix at the origin', () => {
		const nodes = [
			node({ path: 'placed.md', position: [5, -1, 2], degree: 1 }),
			node({ path: 'missing.md', position: undefined, degree: 3 }),
			node({ path: 'nan.md', position: [Number.NaN, 1, 1], degree: 2 }),
		];

		const buffers = buildNodeInstances(nodes, RANKS);

		expect(buffers.count).toBe(1);
		expect(buffers.matrices.length).toBe(16);
		expect(buffers.colors.length).toBe(3);
		expect(translationAt(buffers, 0).join(',')).toBe('5,-1,2');
	});

	it('gives a ghost the ghost color and the fixed small radius, and a degree-0 node the minimum radius', () => {
		const nodes = [
			node({ path: 'ghost', position: [2, 2, 2], degree: 9, community: 7, ghost: true }),
			node({ path: 'leaf.md', position: [0, 0, 1], degree: 0, community: 7 }),
		];

		const buffers = buildNodeInstances(nodes, RANKS);

		expect(colorAt(buffers, 0)).toBe(colorKey(ghostColor()));
		expect(scaleAt(buffers, 0)).toBe(GEOMETRY.minNodeRadius);
		expect(scaleAt(buffers, 1)).toBe(GEOMETRY.minNodeRadius);
	});

	it('grows the radius with sqrt(degree) and clamps it to the constants range', () => {
		const nodes = [
			node({ path: 'd0.md', position: [0, 0, 0], degree: 0 }),
			node({ path: 'd1.md', position: [0, 0, 0], degree: 1 }),
			node({ path: 'd4.md', position: [0, 0, 0], degree: 4 }),
			node({ path: 'huge.md', position: [0, 0, 0], degree: 1_000_000 }),
		];

		const buffers = buildNodeInstances(nodes, RANKS);
		const [r0, r1, r4] = [scaleAt(buffers, 0), scaleAt(buffers, 1), scaleAt(buffers, 2)];

		expect(r0).toBe(GEOMETRY.minNodeRadius);
		expect(r4 - r0).toBeCloseTo(2 * (r1 - r0));
		expect(scaleAt(buffers, 3)).toBe(GEOMETRY.maxNodeRadius);
		for (const radius of [r0, r1, r4]) {
			expect(radius).toBeGreaterThanOrEqual(GEOMETRY.minNodeRadius);
			expect(radius).toBeLessThanOrEqual(GEOMETRY.maxNodeRadius);
		}
	});

	it('sizes the arrays exactly to the written count and keeps every value finite', () => {
		const nodes = [
			node({ path: 'a.md', position: [1, 0, 0], degree: Number.POSITIVE_INFINITY }),
			node({ path: 'b.md', position: [0, 1, 0], degree: -5 }),
			node({ path: 'c.md', position: [0, 0, 1], degree: Number.NaN }),
			node({ path: 'd.md', position: [0, 0, 0], degree: 1_000_000 }),
		];

		const buffers = buildNodeInstances(nodes, RANKS);

		expect(buffers.count).toBe(4);
		expect(buffers.matrices.length).toBe(buffers.count * 16);
		expect(buffers.colors.length).toBe(buffers.count * 3);
		expect([...buffers.matrices].every(Number.isFinite)).toBe(true);
		expect([...buffers.colors].every(Number.isFinite)).toBe(true);
	});
});

describe('buildEdgeSegments', () => {
	const POSITIONS = new Map<string, readonly [number, number, number]>([
		['a.md', [1, 2, 3]],
		['b.md', [-1, 0, 4]],
		['ghost-link', [10, 0, 0]],
	]);

	const positionOf = (key: string): readonly [number, number, number] | undefined =>
		POSITIONS.get(key);

	function edge(overrides: Partial<VisualEdge> & { source: string }): VisualEdge {
		return { target: null, linktext: overrides.source, kind: 'explicit', confidence: 0.5, ...overrides };
	}

	/** Vertex `index` of the position buffer. */
	function vertexAt(buffers: EdgeBuffers, index: number): string {
		const base = index * 3;
		return `${buffers.positions[base]!},${buffers.positions[base + 1]!},${buffers.positions[base + 2]!}`;
	}

	/** Vertex `index` of the color buffer, as stored. */
	function vertexColorAt(buffers: EdgeBuffers, index: number): string {
		const base = index * 3;
		return `${buffers.colors[base]!},${buffers.colors[base + 1]!},${buffers.colors[base + 2]!}`;
	}

	const colorOf: EdgeColorFn = (kind, confidence) => ({
		r: kind === 'explicit' ? 1 : 0,
		g: confidence,
		b: kind === 'inferred' ? 1 : 0,
	});

	it('writes two vertices per edge in input order with one color per vertex', () => {
		const edges = [
			edge({ source: 'a.md', target: 'b.md', linktext: 'b', kind: 'explicit', confidence: 0.5 }),
			edge({ source: 'b.md', target: 'a.md', linktext: 'a', kind: 'inferred', confidence: 0.25 }),
		];

		const buffers = buildEdgeSegments(edges, positionOf, colorOf);

		expect(buffers.count).toBe(2);
		expect(buffers.positions.length).toBe(12);
		expect(buffers.colors.length).toBe(12);
		expect([vertexAt(buffers, 0), vertexAt(buffers, 1), vertexAt(buffers, 2), vertexAt(buffers, 3)].join('|')).toBe(
			'1,2,3|-1,0,4|-1,0,4|1,2,3',
		);
	});

	it('skips an edge with an unresolved endpoint unless a ghost position exists for its linktext', () => {
		const edges = [
			edge({ source: 'missing.md', target: 'a.md' }),
			edge({ source: 'a.md', target: null, linktext: 'nowhere' }),
			edge({ source: 'a.md', target: null, linktext: 'ghost-link' }),
		];

		const buffers = buildEdgeSegments(edges, positionOf, colorOf);

		expect(buffers.count).toBe(1);
		expect(buffers.positions.length).toBe(6);
		expect(vertexAt(buffers, 0)).toBe('1,2,3');
		expect(vertexAt(buffers, 1)).toBe('10,0,0');
	});

	it('skips a non-finite endpoint position', () => {
		const buffers = buildEdgeSegments(
			[edge({ source: 'a.md', target: 'nan.md' })],
			(key) => (key === 'a.md' ? [1, 2, 3] : [Number.NaN, 0, 0]),
			colorOf,
		);

		expect(buffers.count).toBe(0);
		expect(buffers.positions.length).toBe(0);
	});

	it('colors both vertices of one edge the same, once per edge, from kind and confidence', () => {
		const calls: Array<[EdgeKind, number]> = [];
		const recording: EdgeColorFn = (kind, confidence) => {
			calls.push([kind, confidence]);
			return colorOf(kind, confidence);
		};
		const edges = [
			edge({ source: 'a.md', target: 'b.md', kind: 'explicit', confidence: 0.75 }),
			edge({ source: 'b.md', target: 'a.md', kind: 'inferred', confidence: 0.5 }),
		];

		const buffers = buildEdgeSegments(edges, positionOf, recording);

		expect(vertexColorAt(buffers, 0)).toBe(vertexColorAt(buffers, 1));
		expect(vertexColorAt(buffers, 2)).toBe(vertexColorAt(buffers, 3));
		expect(vertexColorAt(buffers, 0)).not.toBe(vertexColorAt(buffers, 2));
		expect(calls.map(([kind, confidence]) => `${kind}:${confidence}`).join('|')).toBe(
			'explicit:0.75|inferred:0.5',
		);
	});

	it('preserves the input order - the builder never re-sorts', () => {
		const edges = [
			edge({ source: 'a.md', target: 'b.md' }),
			edge({ source: 'b.md', target: 'ghost-link' }),
		];

		const forward = buildEdgeSegments(edges, positionOf, colorOf);
		const reversed = buildEdgeSegments([...edges].reverse(), positionOf, colorOf);

		expect(vertexAt(reversed, 0)).toBe(vertexAt(forward, 2));
		expect(vertexAt(reversed, 2)).toBe(vertexAt(forward, 0));
	});
});

describe('communityCentroids', () => {
	const POSITIONS: Record<string, readonly [number, number, number]> = {
		'a.md': [0, 0, 0],
		'b.md': [2, 0, 0],
		'c.md': [1, 1, 1],
	};
	const positionOf = (path: string): readonly [number, number, number] | undefined => POSITIONS[path];

	it('returns the mean position per community, with one shared bucket for null', () => {
		const communities = new Map<string, number | null>([
			['a.md', 1],
			['b.md', 1],
			['c.md', null],
		]);

		const centroids = communityCentroids(['a.md', 'b.md', 'c.md'], communities, positionOf);

		expect(centroids.get(1)).toEqual([1, 0, 0]);
		expect(centroids.get(null)).toEqual([1, 1, 1]);
	});

	it('omits a community whose members all lack positions', () => {
		const communities = new Map<string, number | null>([
			['missing.md', 2],
			['a.md', 1],
		]);

		const centroids = communityCentroids(['missing.md', 'a.md'], communities, positionOf);

		expect(centroids.has(2)).toBe(false);
		expect(centroids.get(1)).toEqual([0, 0, 0]);
	});

	it('is deterministic: the same input yields the same buckets', () => {
		const communities = new Map<string, number | null>([
			['a.md', 1],
			['b.md', 1],
			['c.md', null],
		]);

		const first = [...communityCentroids(['a.md', 'b.md', 'c.md'], communities, positionOf)];
		const second = [...communityCentroids(['a.md', 'b.md', 'c.md'], communities, positionOf)];

		expect(first).toEqual(second);
	});
});

describe('aggregatesToVisualNodes', () => {
	const aggregates: AggregateNode[] = [
		{ key: 'community:1', community: 1, memberCount: 3 },
		{ key: 'unassigned', community: null, memberCount: 1 },
		{ key: 'community:9', community: 9, memberCount: 2 },
	];
	const centroids = new Map<number | null, readonly [number, number, number]>([
		[1, [1, 2, 3]],
		[null, [0, 0, 0]],
	]);

	it('maps each aggregate to a visual node at its community centroid and skips a missing centroid', () => {
		const nodes = aggregatesToVisualNodes(aggregates, centroids);

		expect(nodes).toHaveLength(2);
		expect(nodes[0]).toEqual({
			path: 'community:1',
			position: [1, 2, 3],
			degree: 3,
			community: 1,
		});
		expect(nodes[1]).toEqual({
			path: 'unassigned',
			position: [0, 0, 0],
			degree: 1,
			community: null,
		});
	});

	it('returns an empty list when no aggregate has a centroid', () => {
		expect(aggregatesToVisualNodes(aggregates, new Map())).toEqual([]);
	});
});

describe('buildAggregateEdgeSegments', () => {
	const POSITIONS = new Map<string, readonly [number, number, number]>([
		['community:1', [0, 0, 0]],
		['community:2', [3, 0, 0]],
	]);
	const positionOf = (key: string): readonly [number, number, number] | undefined =>
		POSITIONS.get(key);
	const COLOR = { r: 0.5, g: 0.25, b: 0.125 };

	function vertexAt(buffers: EdgeBuffers, index: number): string {
		const base = index * 3;
		return `${buffers.positions[base]!},${buffers.positions[base + 1]!},${buffers.positions[base + 2]!}`;
	}

	it('emits one segment per aggregated edge with both vertices in the neutral color, skipping missing endpoints', () => {
		const buffers = buildAggregateEdgeSegments(
			[
				{ source: 'community:1', target: 'community:2', weight: 2 },
				{ source: 'community:1', target: 'community:9', weight: 1 },
			],
			positionOf,
			COLOR,
		);

		expect(buffers.count).toBe(1);
		expect(buffers.positions.length).toBe(6);
		expect(buffers.colors.length).toBe(6);
		expect(vertexAt(buffers, 0)).toBe('0,0,0');
		expect(vertexAt(buffers, 1)).toBe('3,0,0');
		const expected = `${Math.fround(COLOR.r)},${Math.fround(COLOR.g)},${Math.fround(COLOR.b)}`;
		for (let index = 0; index < 2; index++) {
			const base = index * 3;
			expect(
				`${buffers.colors[base]!},${buffers.colors[base + 1]!},${buffers.colors[base + 2]!}`,
			).toBe(expected);
		}
	});

	it('returns empty exact-sized buffers when nothing can be drawn', () => {
		const buffers = buildAggregateEdgeSegments(
			[{ source: 'community:1', target: 'community:2', weight: 1 }],
			() => undefined,
			COLOR,
		);

		expect(buffers.count).toBe(0);
		expect(buffers.positions.length).toBe(0);
		expect(buffers.colors.length).toBe(0);
	});
});
