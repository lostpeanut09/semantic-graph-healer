/**
 * Every tunable number the detection engine reads, plus the rounding helpers
 * used at record boundaries. Constants are injected through the context, never
 * imported by detectors directly.
 */
import type { DetectorId } from './types';

/** One density band: an upper bound and what a density under it means. */
export interface DensityBand {
	readonly id: string;
	readonly max: number;
	readonly interpretation: string;
}

/** Every tunable number the detection engine reads; injected through the context. */
export interface DetectionConstants {
	readonly confidences: Readonly<Record<DetectorId, number>>;
	readonly structuralGapHubGuard: number;
	readonly structuralGapMaxMiddles: number;
	readonly bridgeCap: number;
	readonly densityBands: readonly DensityBand[];
	readonly hierarchyKeys: readonly string[];
	readonly levelKeys: readonly string[];
	readonly inverseHierarchyKey: Readonly<Record<string, string>>;
	readonly allowMultiValue: readonly string[];
	readonly freshnessHorizonDays: number;
	readonly maxCanvasBytes: number;
	readonly factLimits: {
		readonly maxKeys: number;
		readonly maxValuesPerKey: number;
		readonly maxStringLength: number;
		readonly maxTags: number;
		readonly maxHeadings: number;
	};
}

/**
 * The shipped defaults: per-detector confidences from the detector catalog,
 * thresholds matching the mock-vault fixtures, and four ascending density bands.
 */
export const DEFAULT_CONSTANTS: DetectionConstants = Object.freeze({
	confidences: Object.freeze({
		orphan: 1.0,
		'broken-link': 1.0,
		'structural-gap': 0.6,
		'missing-reciprocal': 0.7,
		cycle: 1.0,
		'black-hole': 0.9,
		'moc-saturation': 0.8,
		'taxonomic-skip': 0.5,
		'branching-violation': 0.9,
		'semantic-incongruence': 0.4,
		'bridge-note': 0.5,
		'isolated-cluster': 0.9,
		'structural-deviation': 0.7,
		'canvas-black-hole': 0.8,
		// Fallback only: the tag-propagation detector's finding confidence is
		// the per-tag children coverage, never this constant.
		'tag-propagation': 0.8,
	}),
	structuralGapHubGuard: 50,
	structuralGapMaxMiddles: 10,
	bridgeCap: 100,
	densityBands: Object.freeze([
		{
			id: 'sparse',
			max: 0.0005,
			interpretation: 'Sparse: most notes have few connections; structure comes from a few hubs.',
		},
		{
			id: 'typical',
			max: 0.005,
			interpretation: 'Typical: a linked vault where most notes sit on a few paths.',
		},
		{
			id: 'dense',
			max: 0.02,
			interpretation: 'Dense: heavy cross-linking; orphan and bridge signals matter more than gaps.',
		},
		{
			id: 'hyperlinked',
			max: Number.POSITIVE_INFINITY,
			interpretation: 'Hyperlinked: near-complete linking; degree-based thresholds may need raising.',
		},
	]),
	hierarchyKeys: Object.freeze(['up', 'down', 'parent', 'child', 'next', 'prev']),
	levelKeys: Object.freeze(['up', 'down', 'parent', 'child']),
	inverseHierarchyKey: Object.freeze({
		up: 'down',
		down: 'up',
		parent: 'child',
		child: 'parent',
		next: 'prev',
		prev: 'next',
	}),
	allowMultiValue: Object.freeze(['aliases', 'tags', 'cssclasses']),
	freshnessHorizonDays: 90,
	maxCanvasBytes: 5 * 1024 * 1024,
	factLimits: Object.freeze({
		maxKeys: 100,
		maxValuesPerKey: 20,
		maxStringLength: 200,
		maxTags: 100,
		maxHeadings: 50,
	}),
});

/** Hostile input is not a score: a missing or non-finite number coerces to 0. */
export function finiteOrZero(value: number | undefined): number {
	return value !== undefined && Number.isFinite(value) ? value : 0;
}

/** Clamps a number into 0..1. */
export function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

/** Rounds to three decimals: the record boundary for every reported score. */
export function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}
