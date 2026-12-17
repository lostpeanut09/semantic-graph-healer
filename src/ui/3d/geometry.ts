/**
 * GPU-facing data builders: one InstancedMesh worth of node matrices/colors and
 * one LineSegments worth of edge vertices/colors, as flat typed arrays.
 *
 * Deliberately three-free: this module returns plain typed arrays, and only the
 * lazy 3D module turns them into BufferGeometry/InstancedMesh/material objects.
 * That keeps the eager bundle clean and the contents exactly assertable (T-11-07).
 */
import type { EdgeKind } from '../../model/graph';
import {
	THREE_D_CONSTANTS,
	type GeometryConstants,
	type PaletteConstants,
} from './constants';
import type { AggregateEdge, AggregateNode } from './lod';
import { communityColor, ghostColor, type EdgeColorFn, type Rgb } from './palette';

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
	palette: PaletteConstants = THREE_D_CONSTANTS.palette,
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

		const color =
			node.ghost === true
				? ghostColor(palette)
				: communityColor(node.community, ranks, palette);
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
	let count = 0;
	for (const edge of edges) {
		if (edgeEndpoints(edge, positionOf) !== undefined) count += 1;
	}

	const positions = new Float32Array(count * 6);
	const colors = new Float32Array(count * 6);

	let cursor = 0;
	for (const edge of edges) {
		const endpoints = edgeEndpoints(edge, positionOf);
		if (endpoints === undefined) continue;

		const base = cursor * 6;
		const [source, target] = endpoints;
		positions[base] = source[0];
		positions[base + 1] = source[1];
		positions[base + 2] = source[2];
		positions[base + 3] = target[0];
		positions[base + 4] = target[1];
		positions[base + 5] = target[2];

		const color = edgeColor(edge.kind, edge.confidence);
		for (let vertex = 0; vertex < 2; vertex++) {
			colors[base + vertex * 3] = color.r;
			colors[base + vertex * 3 + 1] = color.g;
			colors[base + vertex * 3 + 2] = color.b;
		}

		cursor += 1;
	}

	return { positions, colors, count: cursor };
}

/** Both endpoint positions of one edge, or undefined when either is unresolved or non-finite. */
function edgeEndpoints(
	edge: VisualEdge,
	positionOf: (key: string) => readonly [number, number, number] | undefined,
):
	| readonly [readonly [number, number, number], readonly [number, number, number]]
	| undefined {
	const source = finitePosition(positionOf(edge.source));
	if (source === undefined) return undefined;
	const target = finitePosition(positionOf(edge.target ?? edge.linktext));
	if (target === undefined) return undefined;
	return [source, target];
}

/**
 * Mean position per community bucket over the given paths, one bucket for
 * null/unknown members. A bucket whose members all lack a finite position is
 * absent - never the origin - so no aggregate is ever placed at a fake point.
 */
export function communityCentroids(
	paths: readonly string[],
	communityByPath: ReadonlyMap<string, number | null>,
	positionOf: (path: string) => readonly [number, number, number] | undefined,
): ReadonlyMap<number | null, readonly [number, number, number]> {
	const sums = new Map<number | null, { x: number; y: number; z: number; count: number }>();
	for (const path of paths) {
		const position = finitePosition(positionOf(path));
		if (position === undefined) continue;
		const community = communityByPath.get(path) ?? null;
		const bucket = sums.get(community);
		if (bucket === undefined) {
			sums.set(community, { x: position[0], y: position[1], z: position[2], count: 1 });
		} else {
			bucket.x += position[0];
			bucket.y += position[1];
			bucket.z += position[2];
			bucket.count += 1;
		}
	}

	const centroids = new Map<number | null, readonly [number, number, number]>();
	for (const [community, { x, y, z, count }] of sums) {
		centroids.set(community, [x / count, y / count, z / count]);
	}
	return centroids;
}

/**
 * Community buckets as renderable nodes: the bucket key is the path, the
 * member count the degree, and the community centroid the position. An
 * aggregate without a centroid is skipped (its members were never placed).
 */
export function aggregatesToVisualNodes(
	aggregates: readonly AggregateNode[],
	centroids: ReadonlyMap<number | null, readonly [number, number, number]>,
): VisualNode[] {
	const nodes: VisualNode[] = [];
	for (const aggregate of aggregates) {
		const position = centroids.get(aggregate.community);
		if (position === undefined) continue;
		nodes.push({
			path: aggregate.key,
			position,
			degree: aggregate.memberCount,
			community: aggregate.community,
		});
	}
	return nodes;
}

/**
 * One segment per aggregated edge, both vertices in the same neutral color
 * (an aggregated edge has no kind or confidence left to style). An edge whose
 * endpoint has no position is skipped, exactly like buildEdgeSegments.
 */
export function buildAggregateEdgeSegments(
	edges: readonly AggregateEdge[],
	positionOf: (key: string) => readonly [number, number, number] | undefined,
	color: Rgb,
): EdgeBuffers {
	let count = 0;
	for (const edge of edges) {
		if (
			finitePosition(positionOf(edge.source)) !== undefined &&
			finitePosition(positionOf(edge.target)) !== undefined
		) {
			count += 1;
		}
	}

	const positions = new Float32Array(count * 6);
	const colors = new Float32Array(count * 6);

	let cursor = 0;
	for (const edge of edges) {
		const source = finitePosition(positionOf(edge.source));
		const target = finitePosition(positionOf(edge.target));
		if (source === undefined || target === undefined) continue;

		const base = cursor * 6;
		positions[base] = source[0];
		positions[base + 1] = source[1];
		positions[base + 2] = source[2];
		positions[base + 3] = target[0];
		positions[base + 4] = target[1];
		positions[base + 5] = target[2];

		for (let vertex = 0; vertex < 2; vertex++) {
			colors[base + vertex * 3] = color.r;
			colors[base + vertex * 3 + 1] = color.g;
			colors[base + vertex * 3 + 2] = color.b;
		}
		cursor += 1;
	}

	return { positions, colors, count: cursor };
}
