import type { Finding, TopologicalMetricRecord } from '../core/detection/types';

/**
 * Shared prop contracts for the dashboard's presentational detail surfaces:
 * the reasoning shell (tribunal rationale, filled by a later producer through
 * the injected supplier) and the graph popup node/link cards (reused by the
 * 3D inspector). These shapes are types only - no AI/provider code is imported
 * here or by the components that render them (the supplier is the only data
 * path into the reasoning shell).
 */

/** One model's verdict entry inside a tribunal rationale. */
export interface TribunalModelEntry {
	readonly model: string;
	readonly verdict: string;
	readonly rationale: string;
	readonly confidence: number;
}

/** The tribunal rationale for one finding; supplied externally, never produced here. */
export interface TribunalRationale {
	readonly verdict: string;
	readonly models: readonly TribunalModelEntry[];
	readonly consensus: string;
}

/** Resolves the rationale for a finding id, or null when unavailable. */
export type RationaleSupplier = (findingId: string) => TribunalRationale | null;

/**
 * Subscribes to rationale-cache stores: the listener fires on every store
 * (warming completing after a view opened included) and the returned
 * function unsubscribes. Lets reactive views re-read the plain supplier Map.
 */
export type RationaleSubscriber = (listener: () => void) => () => void;

/** The production supplier this phase: no producer exists yet, so always null. */
export const NULL_RATIONALE_SUPPLIER: RationaleSupplier = () => null;

/** The locked reasoning empty-state sentence (verbatim). */
export const REASONING_UNAVAILABLE = 'Tribunal rationale unavailable until the semantic and AI layer is available.';

/** One link card: a co-occurring finding rendered as a typed edge. */
export interface GraphLinkDetail {
	/** The originating finding's id: the stable key for keyed list rendering. */
	readonly id: string;
	readonly source: string;
	readonly target: string;
	readonly kind: string;
	readonly confidence: number;
	readonly explanation: string;
}

/**
 * One node card. Degrees and centralities are absent (not zero, not
 * undefined-valued in the rendered text) when no metric record supplied them;
 * components render the em dash for absent fields.
 */
export interface GraphNodeDetail {
	readonly path: string;
	readonly community: number | null;
	readonly inDegree?: number;
	readonly outDegree?: number;
	readonly degree?: number;
	readonly pageRank?: number;
	readonly betweenness?: number;
	readonly topLinks: readonly GraphLinkDetail[];
}

/** Builds the link detail for one co-occurring finding from a source path. */
export function buildLinkDetail(source: string, finding: Finding): GraphLinkDetail {
	const target = finding.notes.find((note) => note !== source) ?? finding.notes[0] ?? source;
	return {
		id: finding.id,
		source,
		target,
		kind: finding.kind,
		confidence: finding.confidence,
		explanation: finding.explanation,
	};
}

/**
 * Builds the node detail for a path: metric fields copied from the record when
 * present (absent fields stay absent), top links capped at five co-occurring
 * findings in the order given.
 */
export function buildNodeDetail(
	metricRecord: TopologicalMetricRecord | null,
	path: string,
	coOccurringFindings: readonly Finding[],
): GraphNodeDetail {
	const topLinks = coOccurringFindings.slice(0, 5).map((finding) => buildLinkDetail(path, finding));
	if (metricRecord === null) {
		return { path, community: null, topLinks };
	}
	return {
		path,
		community: metricRecord.community,
		inDegree: metricRecord.inDegree,
		outDegree: metricRecord.outDegree,
		degree: metricRecord.degree,
		...(metricRecord.pageRank === undefined ? {} : { pageRank: metricRecord.pageRank }),
		...(metricRecord.betweenness === undefined ? {} : { betweenness: metricRecord.betweenness }),
		topLinks,
	};
}
