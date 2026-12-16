import { describe, expect, it } from 'vitest';
import { THREE_D_CONSTANTS } from '../../../src/ui/3d/constants';
import { buildNodeInstances, type NodeBuffers, type VisualNode } from '../../../src/ui/3d/geometry';
import { communityColor, ghostColor } from '../../../src/ui/3d/palette';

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
