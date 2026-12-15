/**
 * The dashboard's pure filter vocabulary: a literal-text, order-preserving
 * narrowing over the detection findings. Filtering allocates only the derived
 * result - the raw findings array stays a plain reassigned array and is never
 * mutated or proxied (T-09-03). No regex anywhere: the query is a literal
 * case-insensitive substring, so user-typed text can never become a pattern.
 */
import type { DetectorId, Finding } from '../core/detection/types';

/** The session-only filter state: query text, one detector kind (or all), a confidence floor. */
export interface DashboardFilters {
	/** Literal case-insensitive substring over notes, explanation and kind. */
	readonly query: string;
	/** `'all'` or exactly one DetectorId. */
	readonly kind: DetectorId | 'all';
	/** Inclusive confidence floor: a finding at exactly this value passes. */
	readonly minConfidence: number;
}

/** The defaults every fresh store starts from and Reset restores (never persisted). */
export const DEFAULT_DASHBOARD_FILTERS: DashboardFilters = Object.freeze({
	query: '',
	kind: 'all',
	minConfidence: 0,
});

/**
 * Exhaustiveness coverage for the kind select: keyed by EVERY DetectorId, so
 * adding a member to the DetectorId union is a compile error here until the
 * new id is listed - it cannot silently disappear from the UI.
 */
const DETECTOR_FILTER_COVERAGE: Record<DetectorId, true> = {
	'black-hole': true,
	'branching-violation': true,
	'bridge-note': true,
	'broken-link': true,
	'canvas-black-hole': true,
	cycle: true,
	'isolated-cluster': true,
	'missing-reciprocal': true,
	'moc-saturation': true,
	orphan: true,
	'semantic-incongruence': true,
	'structural-deviation': true,
	'structural-gap': true,
	'tag-propagation': true,
	'taxonomic-skip': true,
};

/**
 * Every detector id the kind select can render, in code-unit order, derived
 * from the exhaustive coverage map above. This list is the single source the
 * Dashboard select renders from.
 */
export const DETECTOR_FILTER_OPTIONS: readonly DetectorId[] = Object.freeze(
	Object.keys(DETECTOR_FILTER_COVERAGE).sort() as DetectorId[],
);

/**
 * Narrows `findings` by kind equality (unless `'all'`), an inclusive
 * confidence floor, and a literal case-insensitive substring query over the
 * joined notes, explanation and kind. Pure: never mutates the input, never
 * sorts, and always returns a new array.
 */
export function applyFilters(
	findings: readonly Finding[],
	filters: DashboardFilters,
): Finding[] {
	const needle = filters.query.toLowerCase();
	const result: Finding[] = [];
	for (const finding of findings) {
		if (filters.kind !== 'all' && finding.kind !== filters.kind) continue;
		if (finding.confidence < filters.minConfidence) continue;
		if (needle.length > 0) {
			const haystack = `${finding.notes.join(' ')}\n${finding.explanation}\n${finding.kind}`.toLowerCase();
			if (haystack.indexOf(needle) === -1) continue;
		}
		result.push(finding);
	}
	return result;
}
