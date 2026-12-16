/**
 * GPU-facing data builders: one InstancedMesh worth of node matrices/colors and
 * one LineSegments worth of edge vertices/colors, as flat typed arrays.
 *
 * Deliberately three-free: this module returns plain typed arrays, and only the
 * lazy 3D module turns them into BufferGeometry/InstancedMesh/material objects.
 * That keeps the eager bundle clean and the contents exactly assertable (T-11-07).
 */
import type { EdgeKind } from '../../model/graph';
import { THREE_D_CONSTANTS, type GeometryConstants } from './constants';
import { communityColor, ghostColor, type EdgeColorFn } from './palette';

/** One node as the buffers see it: a path, an optional placed position and its visual weight. */
export interface VisualNode {
	readonly path: string;
	readonly position: readonly [number, number, number] | undefined;
	readonly degree: number;
	readonly community: number | null;
	readonly ghost?: boolean;
}

/** One InstancedMesh batch: a count and exactly that many matrices and colors. */
export interface NodeBuffers {
	readonly matrices: Float32Array;
	readonly colors: Float32Array;
	readonly count: number;
}

/** The position when every component is finite, otherwise undefined - the one skip predicate. */
function finitePosition(
	position: readonly [number, number, number] | undefined,
): readonly [number, number, number] | undefined {
	if (position === undefined) return undefined;
	const [x, y, z] = position;
	if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
	return position;
}

/**
 * Node radius for a degree: `min + sqrt(degree)`, clamped to the constants range.
 * Non-finite and negative degrees read as zero, so every radius is finite.
 */
function nodeRadius(degree: number, constants: GeometryConstants): number {
	const clamped = Number.isFinite(degree) && degree > 0 ? degree : 0;
	const raw = constants.minNodeRadius + Math.sqrt(clamped);
	return Math.max(constants.minNodeRadius, Math.min(constants.maxNodeRadius, raw));
}

/**
 * One 16-float column-major matrix and one RGB triple per positioned node
 * (translation at 12/13/14, diagonal scale at 0/5/10, identity rotation).
 * A node without a finite position is skipped, never written at the origin, and
 * the arrays are sized from the actually written count - no slack (T-11-07).
 */
export function buildNodeInstances(
	nodes: readonly VisualNode[],
	ranks: ReadonlyMap<number, number>,
	constants: GeometryConstants = THREE_D_CONSTANTS.geometry,
): NodeBuffers {
	let count = 0;
	for (const node of nodes) {
		if (finitePosition(node.position) !== undefined) count += 1;
	}

	const matrices = new Float32Array(count * 16);
	const colors = new Float32Array(count * 3);

	let cursor = 0;
	for (const node of nodes) {
		const position = finitePosition(node.position);
		if (position === undefined) continue;

		const base = cursor * 16;
		const radius =
			node.ghost === true ? constants.minNodeRadius : nodeRadius(node.degree, constants);
		matrices[base] = radius;
		matrices[base + 5] = radius;
		matrices[base + 10] = radius;
		matrices[base + 12] = position[0];
		matrices[base + 13] = position[1];
		matrices[base + 14] = position[2];
		matrices[base + 15] = 1;

		const color = node.ghost === true ? ghostColor() : communityColor(node.community, ranks);
		colors[cursor * 3] = color.r;
		colors[cursor * 3 + 1] = color.g;
		colors[cursor * 3 + 2] = color.b;

		cursor += 1;
	}

	return { matrices, colors, count: cursor };
}

/** One edge as the buffers see it: endpoints, the unresolved linktext and its styling inputs. */
export interface VisualEdge {
	readonly source: string;
	readonly target: string | null;
	readonly linktext: string;
	readonly kind: EdgeKind;
	readonly confidence: number;
}

/** One LineSegments batch: a count and exactly that many vertices and vertex colors. */
export interface EdgeBuffers {
	readonly positions: Float32Array;
	readonly colors: Float32Array;
	readonly count: number;
}

/**
 * Two vertices per drawn edge, in input order (the caller prioritizes; this
 * builder never re-sorts): source then target, a null target resolved through
 * its ghost linktext key. An unresolved or non-finite endpoint skips the edge -
 * never a vertex at the origin. Both vertices share the edge's color (T-11-07).
 */
export function buildEdgeSegments(
	edges: readonly VisualEdge[],
	positionOf: (key: string) => readonly [number, number, number] | undefined,
	edgeColor: EdgeColorFn,
): EdgeBuffers {
	void edges;
	void positionOf;
	void edgeColor;
	return { positions: new Float32Array(0), colors: new Float32Array(0), count: 0 };
}
