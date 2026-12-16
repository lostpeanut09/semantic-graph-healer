/**
 * Seeded Barnes-Hut 3D force layout: deterministic initial positions from the
 * project's single PRNG, one octree-accelerated iteration over preallocated
 * typed arrays, and a chunked driver that yields on an injected clock.
 *
 * Everything is pure state-in/state-out: the state carries its own scratch, so
 * the driver can move to a worker without an API change and tests need no GPU
 * and no real time (T-11-04, T-11-05).
 */
import { mulberry32 } from '../../core/analysis/random';
import type { GraphView } from '../../core/detection/graphView';
import { runChunked, type ChunkOptions } from '../../core/index/yieldToMain';
import { THREE_D_CONSTANTS } from './constants';

/** Seeded force-layout iteration parameters; every field defaults from THREE_D_CONSTANTS.layout. */
export interface LayoutOptions {
	iterations?: number;
	seed?: number;
	repulsion?: number;
	attraction?: number;
	theta?: number;
	alphaStart?: number;
	alphaDecay?: number;
	alphaMin?: number;
	maxDisplacement?: number;
}

/** Preallocated Barnes-Hut node pool: one flat slot per tree node, eight child slots each. */
export interface OctreeScratch {
	readonly capacity: number;
	readonly child: Int32Array;
	readonly body: Int32Array;
	readonly mass: Float64Array;
	readonly com: Float64Array;
	readonly half: Float64Array;
	readonly center: Float64Array;
	readonly stack: Int32Array;
}

/** Everything one layout run owns: the graph, the preallocated buffers and the cooling state. */
export interface LayoutState {
	readonly view: GraphView;
	readonly positions: Float32Array;
	readonly displacements: Float32Array;
	alpha: number;
	readonly options: Required<LayoutOptions>;
	readonly octree: OctreeScratch;
	/** Unique undirected index pairs (lo, hi), so a reciprocal link attracts once. */
	readonly pairs: Int32Array;
}

/** One Barnes-Hut force iteration over the preallocated state buffers. */

const LAYOUT = THREE_D_CONSTANTS.layout;

/** Traversal stack slots: a depth-first walk pushes up to seven siblings per level. */
const STACK_SIZE = 256;

/** Fills the option bag with the shipped defaults for every field the caller omits. */
function resolveOptions(options: LayoutOptions): Required<LayoutOptions> {
	return {
		iterations: options.iterations ?? LAYOUT.iterations,
		seed: options.seed ?? LAYOUT.seed,
		repulsion: options.repulsion ?? LAYOUT.repulsion,
		attraction: options.attraction ?? LAYOUT.attraction,
		theta: options.theta ?? LAYOUT.barnesHutTheta,
		alphaStart: options.alphaStart ?? LAYOUT.alphaStart,
		alphaDecay: options.alphaDecay ?? LAYOUT.alphaDecay,
		alphaMin: options.alphaMin ?? LAYOUT.alphaMin,
		maxDisplacement: options.maxDisplacement ?? LAYOUT.maxDisplacement,
	};
}

/** Allocates the flat octree pool once: two nodes per body is a safe upper bound. */
function createOctreeScratch(n: number): OctreeScratch {
	const capacity = 2 * n + 8;
	return {
		capacity,
		child: new Int32Array(capacity * 8),
		body: new Int32Array(capacity),
		mass: new Float64Array(capacity),
		com: new Float64Array(capacity * 3),
		half: new Float64Array(capacity),
		center: new Float64Array(capacity * 3),
		stack: new Int32Array(STACK_SIZE),
	};
}

/**
 * Collects each undirected link once as a (lo, hi) index pair. Iterating the
 * sorted notes and their sorted out-neighbors and keying on the ordered pair
 * means a reciprocal link attracts once instead of twice, whatever its
 * direction, and the pair order is fixed by the note order.
 */
function collectPairs(view: GraphView, n: number): Int32Array {
	const index = new Map<string, number>();
	for (let i = 0; i < n; i++) index.set(view.sortedNotes[i]!, i);

	const seen = new Set<number>();
	const pairs: number[] = [];
	for (const note of view.sortedNotes) {
		const from = index.get(note)!;
		for (const target of view.out(note)) {
			const to = index.get(target);
			if (to === undefined) continue;
			const lo = from < to ? from : to;
			const hi = from < to ? to : from;
			const key = lo * n + hi;
			if (seen.has(key)) continue;
			seen.add(key);
			pairs.push(lo, hi);
		}
	}
	return Int32Array.from(pairs);
}

/**
 * Builds the layout state: positions from one `mulberry32(seed)` stream in
 * sorted-note order (a unit cube around the origin), one preallocated buffer
 * per consumer, and the unique undirected pair list. Deterministic by
 * construction: the same graph and seed always yield bit-identical arrays.
 */
export function createLayoutState(view: GraphView, options: LayoutOptions = {}): LayoutState {
	const resolved = resolveOptions(options);
	const n = view.sortedNotes.length;

	const positions = new Float32Array(3 * n);
	const random = mulberry32(resolved.seed);
	for (let i = 0; i < positions.length; i++) positions[i] = random() - 0.5;

	return {
		view,
		positions,
		displacements: new Float32Array(3 * n),
		alpha: resolved.alphaStart,
		options: resolved,
		octree: createOctreeScratch(n),
		pairs: collectPairs(view, n),
	};
}

/** Empty octree slot. A leaf stores its body index; an internal node stores {@link INTERNAL}. */
const EMPTY = -1;
const INTERNAL = -2;
/** Deepest octree level: beyond it, near-coincident bodies share one aggregate leaf. */
const MAX_DEPTH = 24;
/** Squared-distance floor: a coincident pair becomes a finite, deterministic push. */
const MIN_DISTANCE_SQ = 1e-12;
/** Magnitude of the fallback push when two centers of mass coincide. */
const FALLBACK_DIRECTION = 1e-3;

/** Which of the eight octants of `node` holds the point (x, y, z). */
function octantOf(o: OctreeScratch, node: number, x: number, y: number, z: number): number {
	const octantX = x >= o.center[node * 3]! ? 1 : 0;
	const octantY = y >= o.center[node * 3 + 1]! ? 2 : 0;
	const octantZ = z >= o.center[node * 3 + 2]! ? 4 : 0;
	return octantX | octantY | octantZ;
}

/** Initializes one child cell of `parent` in octant `octant`. */
function initNode(o: OctreeScratch, node: number, parent: number, octant: number): void {
	const half = o.half[parent]! / 2;
	o.half[node] = half;
	o.center[node * 3] = o.center[parent * 3]! + (octant & 1 ? half : -half);
	o.center[node * 3 + 1] = o.center[parent * 3 + 1]! + (octant & 2 ? half : -half);
	o.center[node * 3 + 2] = o.center[parent * 3 + 2]! + (octant & 4 ? half : -half);
}

/**
 * Rebuilds the Barnes-Hut octree in the preallocated pool: one root cell over
 * the bounding cube of the positions, then every body inserted along its
 * octant path. Mass and center-of-mass sums accumulate during insertion and are
 * divided once at the end. A leaf that cannot split (max depth or pool bound)
 * stays an aggregate: its mass and center of mass still drive repulsion, so no
 * body is ever lost (T-11-04).
 */
function buildOctree(state: LayoutState): void {
	const { positions, octree: o } = state;
	const n = state.view.sortedNotes.length;

	o.mass.fill(0);
	o.com.fill(0);
	o.body.fill(EMPTY);
	o.child.fill(-1);
	if (n === 0) return;

	let minX = Infinity;
	let minY = Infinity;
	let minZ = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	let maxZ = -Infinity;
	for (let i = 0; i < n; i++) {
		const x = positions[i * 3]!;
		const y = positions[i * 3 + 1]!;
		const z = positions[i * 3 + 2]!;
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (z < minZ) minZ = z;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
		if (z > maxZ) maxZ = z;
	}
	const extent = Math.max(maxX - minX, maxY - minY, maxZ - minZ) / 2;
	o.center[0] = (minX + maxX) / 2;
	o.center[1] = (minY + maxY) / 2;
	o.center[2] = (minZ + maxZ) / 2;
	o.half[0] = extent > 0 ? extent : 1;

	let next = 1;
	for (let i = 0; i < n; i++) {
		const x = positions[i * 3]!;
		const y = positions[i * 3 + 1]!;
		const z = positions[i * 3 + 2]!;
		let node = 0;
		let depth = 0;
		for (;;) {
			o.mass[node] = o.mass[node]! + 1;
			o.com[node * 3] = o.com[node * 3]! + x;
			o.com[node * 3 + 1] = o.com[node * 3 + 1]! + y;
			o.com[node * 3 + 2] = o.com[node * 3 + 2]! + z;

			const body = o.body[node]!;
			if (body === EMPTY) {
				o.body[node] = i;
				break;
			}
			if (body >= 0) {
				// Two bodies need room to split: one child for the resident, one for i.
				if (depth >= MAX_DEPTH || next + 2 > o.capacity) break;
				o.body[node] = INTERNAL;
				const octant = octantOf(o, node, positions[body * 3]!, positions[body * 3 + 1]!, positions[body * 3 + 2]!);
				const child = next++;
				initNode(o, child, node, octant);
				o.child[node * 8 + octant] = child;
				o.mass[child] = 1;
				o.com[child * 3] = positions[body * 3]!;
				o.com[child * 3 + 1] = positions[body * 3 + 1]!;
				o.com[child * 3 + 2] = positions[body * 3 + 2]!;
				o.body[child] = body;
			}

			const octant = octantOf(o, node, x, y, z);
			let child = o.child[node * 8 + octant]!;
			if (child === EMPTY) {
				if (next >= o.capacity) break;
				child = next++;
				initNode(o, child, node, octant);
				o.child[node * 8 + octant] = child;
			}
			node = child;
			depth++;
		}
	}

	for (let node = 0; node < next; node++) {
		const mass = o.mass[node]!;
		if (mass === 0) continue;
		o.com[node * 3] = o.com[node * 3]! / mass;
		o.com[node * 3 + 1] = o.com[node * 3 + 1]! / mass;
		o.com[node * 3 + 2] = o.com[node * 3 + 2]! / mass;
	}
}

/**
 * Accumulates Barnes-Hut repulsion into the displacement buffer: walk the tree
 * per body, open a cell only while `size / distance > theta`, and otherwise
 * treat it as one point mass at its center of mass. A coincident center gets a
 * deterministic index-derived direction instead of dividing by zero.
 */
function applyRepulsion(state: LayoutState): void {
	const { positions, displacements, octree: o, options } = state;
	const n = state.view.sortedNotes.length;
	const theta2 = options.theta * options.theta;
	const repulsion = options.repulsion;
	const stack = o.stack;

	for (let i = 0; i < n; i++) {
		const px = positions[i * 3]!;
		const py = positions[i * 3 + 1]!;
		const pz = positions[i * 3 + 2]!;
		let dx = 0;
		let dy = 0;
		let dz = 0;
		let top = 0;
		stack[top++] = 0;
		while (top > 0) {
			const node = stack[--top]!;
			const mass = o.mass[node]!;
			if (mass === 0) continue;
			const body = o.body[node]!;
			if (mass === 1 && body === i) continue;

			let bx = o.com[node * 3]! - px;
			let by = o.com[node * 3 + 1]! - py;
			let bz = o.com[node * 3 + 2]! - pz;
			let distanceSq = bx * bx + by * by + bz * bz;
			const size = 2 * o.half[node]!;

			if (body === INTERNAL && size * size > theta2 * distanceSq) {
				for (let octant = 0; octant < 8; octant++) {
					const child = o.child[node * 8 + octant]!;
					if (child !== EMPTY) stack[top++] = child;
				}
				continue;
			}

			if (distanceSq < MIN_DISTANCE_SQ) {
				bx = ((i % 3) - 1) * FALLBACK_DIRECTION;
				by = ((Math.floor(i / 3) % 3) - 1) * FALLBACK_DIRECTION;
				bz = ((Math.floor(i / 9) % 3) - 1) * FALLBACK_DIRECTION;
				if (bx === 0 && by === 0 && bz === 0) bx = FALLBACK_DIRECTION;
				distanceSq = bx * bx + by * by + bz * bz;
			}

			const force = (repulsion * mass) / distanceSq;
			dx -= bx * force;
			dy -= by * force;
			dz -= bz * force;
		}
		displacements[i * 3] = displacements[i * 3]! + dx;
		displacements[i * 3 + 1] = displacements[i * 3 + 1]! + dy;
		displacements[i * 3 + 2] = displacements[i * 3 + 2]! + dz;
	}
}

/**
 * Accumulates spring attraction over the unique undirected pairs. With a spring
 * term proportional to distance the per-axis delta is simply `attraction` times
 * the endpoint difference, applied with opposite signs to the two endpoints.
 */
function applyAttraction(state: LayoutState): void {
	const { positions, displacements, pairs, options } = state;
	const attraction = options.attraction;
	for (let pair = 0; pair < pairs.length; pair += 2) {
		const a = pairs[pair]!;
		const b = pairs[pair + 1]!;
		const dx = positions[b * 3]! - positions[a * 3]!;
		const dy = positions[b * 3 + 1]! - positions[a * 3 + 1]!;
		const dz = positions[b * 3 + 2]! - positions[a * 3 + 2]!;
		if (dx * dx + dy * dy + dz * dz < MIN_DISTANCE_SQ) continue;
		displacements[a * 3] = displacements[a * 3]! + attraction * dx;
		displacements[a * 3 + 1] = displacements[a * 3 + 1]! + attraction * dy;
		displacements[a * 3 + 2] = displacements[a * 3 + 2]! + attraction * dz;
		displacements[b * 3] = displacements[b * 3]! - attraction * dx;
		displacements[b * 3 + 1] = displacements[b * 3 + 1]! - attraction * dy;
		displacements[b * 3 + 2] = displacements[b * 3 + 2]! - attraction * dz;
	}
}

/**
 * Applies the cooled, clamped displacement to every position: scale by alpha,
 * cap the vector magnitude at maxDisplacement (a non-finite sum moves nothing),
 * then add.
 */
function applyDisplacements(state: LayoutState): void {
	const { positions, displacements, options } = state;
	const n = state.view.sortedNotes.length;
	const alpha = state.alpha;
	const max = options.maxDisplacement;
	const maxSq = max * max;
	for (let i = 0; i < n; i++) {
		let dx = displacements[i * 3]! * alpha;
		let dy = displacements[i * 3 + 1]! * alpha;
		let dz = displacements[i * 3 + 2]! * alpha;
		const magnitudeSq = dx * dx + dy * dy + dz * dz;
		if (!Number.isFinite(magnitudeSq)) {
			dx = 0;
			dy = 0;
			dz = 0;
		} else if (magnitudeSq > maxSq) {
			const scale = max / Math.sqrt(magnitudeSq);
			dx *= scale;
			dy *= scale;
			dz *= scale;
		}
		positions[i * 3] = positions[i * 3]! + dx;
		positions[i * 3 + 1] = positions[i * 3 + 1]! + dy;
		positions[i * 3 + 2] = positions[i * 3 + 2]! + dz;
	}
}

/**
 * One iteration: zero the displacements, rebuild the octree, accumulate
 * repulsion and attraction, apply the cooled clamp, then decay alpha. Below
 * alphaMin the layout is idle - displacements stay exactly zero and positions
 * do not move - so a driver can keep calling it without any drift.
 */
export function layoutStep(state: LayoutState): void {
	const { displacements, options } = state;
	displacements.fill(0);
	if (state.alpha < options.alphaMin) return;

	buildOctree(state);
	applyRepulsion(state);
	applyAttraction(state);
	applyDisplacements(state);

	state.alpha *= 1 - options.alphaDecay;
}

/**
 * Drives the layout in bounded slices: one item per iteration index, with
 * `runChunked` yielding whenever the injected clock says the budget is spent,
 * and a cancellation check between slices. Returns the state's own positions
 * array - the result needs no copy, and chunking never changes it.
 */
export async function runLayout(
	state: LayoutState,
	chunk: ChunkOptions & { shouldStop?: () => boolean } = {},
): Promise<Float32Array> {
	const iterations: number[] = new Array(state.options.iterations);
	for (let i = 0; i < iterations.length; i++) iterations[i] = i;
	let stopped = false;

	await runChunked(
		iterations,
		() => {
			if (stopped) return;
			if (chunk.shouldStop?.()) {
				stopped = true;
				return;
			}
			layoutStep(state);
		},
		{ budgetMs: chunk.budgetMs, now: chunk.now, yield: chunk.yield },
	);

	return state.positions;
}
