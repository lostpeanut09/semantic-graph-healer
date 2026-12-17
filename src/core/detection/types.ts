/**
 * The detection contract every phase after 5 consumes: findings are plain data,
 * detectors are pure objects over an injected context, and the report is canonical.
 *
 * This module imports types only - it has no runtime imports at all, so the
 * worker bundle stays dependency-free.
 */
import type { NoteFacts } from '../../model/noteFacts';
import type { GraphStats } from '../../ports/graphEngine';
import type { DetectionConstants } from './constants';
import type { GraphView } from './graphView';
import type { MetricsSummary } from './metrics';
import type { DerivedIndexes } from './prepare';

/** Every detector id the registry can produce. */
export type DetectorId =
	| 'orphan'
	| 'broken-link'
	| 'structural-gap'
	| 'missing-reciprocal'
	| 'cycle'
	| 'black-hole'
	| 'moc-saturation'
	| 'taxonomic-skip'
	| 'branching-violation'
	| 'semantic-incongruence'
	| 'bridge-note'
	| 'isolated-cluster'
	| 'structural-deviation'
	| 'canvas-black-hole'
	| 'tag-propagation';

/** The repair suggestions a finding can carry as data (no UI strings). */
export type SuggestionKind =
	| 'reconnect-orphan'
	| 'create-note'
	| 'triple-relink'
	| 'add-reciprocal'
	| 'break-cycle'
	| 'add-outgoing-links'
	| 'split-moc'
	| 'add-middle-link'
	| 'choose-branch'
	| 'resolve-conflict'
	| 'swap-direction'
	| 'add-children'
	| 'strengthen-bridge'
	| 'merge-cluster'
	| 'consolidate-folder'
	| 'add-canvas-edge'
	| 'create-moc'
	| 'propagate-tags';

/** One suggested repair: a discriminator plus machine-readable payload. */
export interface Suggestion {
	readonly kind: SuggestionKind;
	readonly payload: Readonly<Record<string, unknown>>;
}

/** One detected problem: stable id, kind, confidence, affected notes, explanation, repair. */
export interface Finding {
	readonly id: string;
	readonly kind: DetectorId;
	readonly confidence: number;
	readonly notes: readonly string[];
	readonly explanation: string;
	readonly suggestion: Suggestion;
}

/** A pure detector: reads the context, returns new findings, never mutates. */
export interface Detector {
	readonly id: DetectorId;
	detect(context: DetectionContext): Finding[];
}

/**
 * Tunable detection behavior; every field optional because callers pass only
 * what they override. The three stamps let the index service carry its
 * timestamps through `detect(options)` into the context.
 */
export interface DetectionOptions {
	readonly orphanEdgeFilter?: 'all' | 'hierarchy';
	readonly cycleScope?: 'vault' | 'folder';
	readonly allowNextBranching?: boolean;
	readonly allowPrevBranching?: boolean;
	readonly blackHoleMinInDegree?: number;
	readonly mocSaturationMaxChildren?: number;
	readonly now?: number;
	readonly analyzedAt?: number | null;
	readonly lastMetadataEventAt?: number | null;
}

/**
 * The static option defaults. `now` is 0 here as "not stamped": resolveOptions
 * replaces it with the current clock when the caller injects none.
 */
export const DEFAULT_DETECTION_OPTIONS: Required<DetectionOptions> = Object.freeze({
	orphanEdgeFilter: 'all',
	cycleScope: 'vault',
	allowNextBranching: false,
	allowPrevBranching: false,
	blackHoleMinInDegree: 10,
	mocSaturationMaxChildren: 25,
	now: 0,
	analyzedAt: null,
	lastMetadataEventAt: null,
});

/** Fills every option from the defaults, stamping the clock only when none was injected. */
export function resolveOptions(options: DetectionOptions = {}): Required<DetectionOptions> {
	const fallback = DEFAULT_DETECTION_OPTIONS;
	return {
		orphanEdgeFilter: options.orphanEdgeFilter ?? fallback.orphanEdgeFilter,
		cycleScope: options.cycleScope ?? fallback.cycleScope,
		allowNextBranching: options.allowNextBranching ?? fallback.allowNextBranching,
		allowPrevBranching: options.allowPrevBranching ?? fallback.allowPrevBranching,
		blackHoleMinInDegree: options.blackHoleMinInDegree ?? fallback.blackHoleMinInDegree,
		mocSaturationMaxChildren: options.mocSaturationMaxChildren ?? fallback.mocSaturationMaxChildren,
		now: options.now ?? Date.now(),
		analyzedAt: options.analyzedAt ?? null,
		lastMetadataEventAt: options.lastMetadataEventAt ?? null,
	};
}

/** Everything a detector may read; injected, never imported as mutable state. */
export interface DetectionContext {
	readonly graph: GraphView;
	readonly notes: ReadonlyMap<string, NoteFacts>;
	readonly communities: ReadonlyMap<string, number>;
	readonly derived: DerivedIndexes;
	readonly constants: DetectionConstants;
	readonly options: Required<DetectionOptions>;
	readonly now: number;
	readonly analyzedAt: number | null;
	readonly lastMetadataEventAt: number | null;
}

/** A detector that threw: isolated so the rest of the report survives. */
export interface DetectorError {
	readonly detector: DetectorId;
	readonly message: string;
}

/** The health record: four clamped 0..1 axes plus the density band id (no UI labels). */
export interface HealthReport {
	readonly connectivity: number;
	readonly linkIntegrity: number;
	readonly structure: number;
	readonly freshness: number;
	readonly densityBand: string;
}

/**
 * One note's topological metric record. Degree and community are
 * detection-owned; pageRank/betweenness are analysis-owned - the analysis pass
 * computes them and surfaces them through AnalysisReport, so a detection
 * report always leaves them absent.
 */
export interface TopologicalMetricRecord {
	readonly path: string;
	readonly inDegree: number;
	readonly outDegree: number;
	readonly degree: number;
	readonly community: number | null;
	/** Analysis-owned (ANL-01): filled by the analysis pass, surfaced through AnalysisReport. */
	readonly pageRank?: number;
	/** Analysis-owned (ANL-02): filled by the analysis pass, surfaced through AnalysisReport. */
	readonly betweenness?: number;
}

/** What the canvas adapter contributes: parse counters, skips, and canvas findings. */
export interface CanvasReport {
	readonly canvases: number;
	readonly parsed: number;
	readonly skipped: readonly { path: string; reason: string }[];
	readonly danglingEdges: number;
	readonly findings: readonly Finding[];
}

/** One canonical detection pass: findings, health, metrics, canvas, counters, errors. */
export interface DetectionReport {
	readonly findings: readonly Finding[];
	readonly health: HealthReport;
	readonly metrics: readonly TopologicalMetricRecord[];
	readonly summary: MetricsSummary;
	readonly canvas: CanvasReport;
	readonly generatedAt: number;
	readonly graph: GraphStats;
	readonly factCoverage: { notesWithFacts: number; totalNotes: number };
	readonly detectorErrors: readonly DetectorError[];
}
