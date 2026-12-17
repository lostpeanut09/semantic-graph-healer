/**
 * Every tunable the 3D view reads, grouped per concern and injected through
 * function arguments - no 3D module imports a number directly (the same rule
 * the analysis and detection cores follow). Declared once for the whole phase
 * so later plans consume it instead of editing it.
 *
 * Colors are normalized RGB triples (each channel 0..1) - plain data, never a
 * string or markup (T-11-02).
 */
import type { EdgeKind } from '../../model/graph';

/** A normalized RGB triple: one channel per field, each in 0..1. */
export interface Rgb {
	readonly r: number;
	readonly g: number;
	readonly b: number;
}

/** Level-of-detail tiers and the draw caps each tier clamps to. */
export interface LodConstants {
	/** At or below this node count the full-detail tier renders. */
	readonly fullMaxNodes: number;
	/** At or below this node count the reduced tier renders; above it, aggregated. */
	readonly reducedMaxNodes: number;
	/** Tier switches only past this fraction of a threshold, so a count hovering at the boundary cannot flicker. */
	readonly hysteresisRatio: number;
	/** Edges drawn per frame at most (sampled by priority above this). */
	readonly maxVisibleEdges: number;
	/** Nodes drawn per frame at most (aggregated by community above this). */
	readonly maxVisibleNodes: number;
}

/** Seeded force-layout iteration parameters. */
export interface LayoutConstants {
	/** Deterministic seed: the same graph always lays out identically. */
	readonly seed: number;
	/** Hard iteration bound per layout run. */
	readonly iterations: number;
	/** Barnes-Hut opening angle: lower is more exact, higher is faster. */
	readonly barnesHutTheta: number;
	/** Repulsion strength between nodes. */
	readonly repulsion: number;
	/** Attraction strength along edges. */
	readonly attraction: number;
	/** Initial cooling temperature. */
	readonly alphaStart: number;
	/** Per-iteration cooling factor. */
	readonly alphaDecay: number;
	/** Temperature at which the layout stops early. */
	readonly alphaMin: number;
	/** Per-iteration position delta bound, so one step can never explode. */
	readonly maxDisplacement: number;
}

/** Camera projection and orbit limits. */
export interface CameraConstants {
	readonly fov: number;
	readonly near: number;
	readonly far: number;
	readonly initialDistance: number;
	readonly minDistance: number;
	readonly maxDistance: number;
	/** Lowest polar angle kept, so the camera never flips through the pole. */
	readonly minPolar: number;
	readonly rotateSpeed: number;
	readonly zoomSpeed: number;
	/** Duration of the focus-note camera tween. */
	readonly focusTweenMs: number;
}

/** Hard caps on what is loaded and drawn (T-11-01). */
export interface CapConstants {
	/** Load cap: notes read from the vault at most. Deliberately above `lod.reducedMaxNodes` so the aggregated tier stays reachable. */
	readonly maxNodes: number;
	/** Ghost descriptors kept at most, ordered by linktext code units. */
	readonly maxGhosts: number;
	/** Device pixel ratio clamp. */
	readonly maxPixelRatio: number;
	/** Canvas side clamp in CSS pixels. */
	readonly maxCanvasPx: number;
}

/** Label budget. */
export interface LabelConstants {
	/** Labels drawn at most in the full-detail tier. */
	readonly maxLabels: number;
}

/** The visual vocabulary: community palette, ghost, background and tail. */
export interface PaletteConstants {
	/**
	 * The eight Okabe-Ito colors, ordered by community size rank. The eighth
	 * slot is light gray instead of black, which would vanish on the dark
	 * background below.
	 */
	readonly okabeIto: readonly Rgb[];
	/** Every rank past the palette, and every unknown community. */
	readonly neutralTail: Rgb;
	/** Unresolved-target ghost nodes. */
	readonly ghost: Rgb;
	/** Highlight color for the focused node's incident edges. */
	readonly highlight: Rgb;
	/** Scene background. */
	readonly background: Rgb;
}

/** Edge color vocabulary: kind by base hue, confidence by lightness. */
export interface EdgeColorConstants {
	/** One base color per edge kind. */
	readonly kindBases: Readonly<Record<EdgeKind, Rgb>>;
	/** HSL lightness at confidence 0. */
	readonly minLightness: number;
	/** HSL lightness at confidence 1. */
	readonly maxLightness: number;
}

/** Edge draw priority when the LOD tier samples edges. */
export interface EdgePriorityConstants {
	/** Lower rank is kept first. */
	readonly kindRank: Readonly<Record<EdgeKind, number>>;
}

/** Per-node geometry budgets. */
export interface GeometryConstants {
	readonly minNodeRadius: number;
	readonly maxNodeRadius: number;
	/** Latitudinal/longitudinal segments of one node sphere. */
	readonly sphereSegments: number;
}

/** Every tunable the 3D view reads; injected, never imported as a literal. */
export interface ThreeDConstants {
	readonly lod: LodConstants;
	readonly layout: LayoutConstants;
	readonly camera: CameraConstants;
	readonly caps: CapConstants;
	readonly labels: LabelConstants;
	readonly palette: PaletteConstants;
	readonly edgeColor: EdgeColorConstants;
	readonly edgePriority: EdgePriorityConstants;
	readonly geometry: GeometryConstants;
}

/** The shipped defaults for the whole 3D surface. */
export const THREE_D_CONSTANTS: ThreeDConstants = Object.freeze({
	lod: Object.freeze({
		fullMaxNodes: 2_000,
		reducedMaxNodes: 20_000,
		hysteresisRatio: 0.1,
		maxVisibleEdges: 20_000,
		maxVisibleNodes: 20_000,
	}),
	layout: Object.freeze({
		seed: 0x5eed,
		iterations: 300,
		barnesHutTheta: 0.9,
		repulsion: 1,
		attraction: 1,
		alphaStart: 1,
		alphaDecay: 0.02,
		alphaMin: 0.01,
		maxDisplacement: 10,
	}),
	camera: Object.freeze({
		fov: 60,
		near: 0.1,
		far: 5_000,
		initialDistance: 120,
		minDistance: 10,
		maxDistance: 800,
		minPolar: 0.05,
		rotateSpeed: 0.005,
		zoomSpeed: 0.001,
		focusTweenMs: 300,
	}),
	caps: Object.freeze({
		maxNodes: 100_000,
		maxGhosts: 500,
		maxPixelRatio: 2,
		maxCanvasPx: 4_096,
	}),
	labels: Object.freeze({
		maxLabels: 50,
	}),
	palette: Object.freeze({
		okabeIto: Object.freeze([
			Object.freeze({ r: 0.902, g: 0.624, b: 0 }), // orange #E69F00
			Object.freeze({ r: 0.337, g: 0.706, b: 0.914 }), // sky blue #56B4E9
			Object.freeze({ r: 0, g: 0.62, b: 0.451 }), // bluish green #009E73
			Object.freeze({ r: 0.941, g: 0.894, b: 0.259 }), // yellow #F0E442
			Object.freeze({ r: 0, g: 0.447, b: 0.698 }), // blue #0072B2
			Object.freeze({ r: 0.835, g: 0.369, b: 0 }), // vermillion #D55E00
			Object.freeze({ r: 0.8, g: 0.475, b: 0.655 }), // reddish purple #CC79A7
			Object.freeze({ r: 0.85, g: 0.85, b: 0.85 }), // light gray #D9D9D9 (black is invisible on the dark background)
		]),
		neutralTail: Object.freeze({ r: 0.55, g: 0.55, b: 0.55 }),
		ghost: Object.freeze({ r: 0.72, g: 0.74, b: 0.78 }),
		highlight: Object.freeze({ r: 1, g: 1, b: 1 }),
		background: Object.freeze({ r: 0.07, g: 0.08, b: 0.09 }),
	}),
	edgeColor: Object.freeze({
		kindBases: Object.freeze({
			explicit: Object.freeze({ r: 0, g: 0.447, b: 0.698 }), // blue #0072B2
			semantic: Object.freeze({ r: 0, g: 0.62, b: 0.451 }), // bluish green #009E73
			inferred: Object.freeze({ r: 0.902, g: 0.624, b: 0 }), // orange #E69F00
			ai_generated: Object.freeze({ r: 0.8, g: 0.475, b: 0.655 }), // reddish purple #CC79A7
		}),
		minLightness: 0.35,
		maxLightness: 0.8,
	}),
	edgePriority: Object.freeze({
		kindRank: Object.freeze({
			explicit: 0,
			inferred: 1,
			semantic: 2,
			ai_generated: 3,
		}),
	}),
	geometry: Object.freeze({
		minNodeRadius: 1,
		maxNodeRadius: 6,
		sphereSegments: 8,
	}),
});
