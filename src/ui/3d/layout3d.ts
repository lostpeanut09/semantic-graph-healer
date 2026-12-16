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
export function layoutStep(_state: LayoutState): void {
	// skeleton: the octree walk lands in the next commit
}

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
		displacements: new Float32Array(n),
		alpha: resolved.alphaStart,
		options: resolved,
		octree: createOctreeScratch(n),
		pairs: collectPairs(view, n),
	};
}
