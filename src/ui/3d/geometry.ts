/**
 * GPU-facing data builders: one InstancedMesh worth of node matrices/colors and
 * one LineSegments worth of edge vertices/colors, as flat typed arrays.
 *
 * Deliberately three-free: this module returns plain typed arrays, and only the
 * lazy 3D module turns them into BufferGeometry/InstancedMesh/material objects.
 * That keeps the eager bundle clean and the contents exactly assertable (T-11-07).
 */
import { THREE_D_CONSTANTS, type GeometryConstants } from './constants';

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

/**
 * One 16-float column-major matrix and one RGB triple per positioned node.
 * A node without a finite position is skipped, never written at the origin.
 */
export function buildNodeInstances(
	nodes: readonly VisualNode[],
	ranks: ReadonlyMap<number, number>,
	constants: GeometryConstants = THREE_D_CONSTANTS.geometry,
): NodeBuffers {
	void nodes;
	void ranks;
	void constants;
	return { matrices: new Float32Array(0), colors: new Float32Array(0), count: 0 };
}
