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
 * Every detector id the kind select can render, in code-unit order. This list
 * is the single source the Dashboard select renders from, so a future
 * detector id cannot silently disappear from the UI.
 */
export const DETECTOR_FILTER_OPTIONS: readonly DetectorId[] = Object.freeze([
	'black-hole',
	'branching-violation',
	'bridge-note',
	'broken-link',
	'canvas-black-hole',
	'cycle',
	'isolated-cluster',
	'missing-reciprocal',
	'moc-saturation',
	'orphan',
	'semantic-incongruence',
	'structural-deviation',
	'structural-gap',
	'tag-propagation',
	'taxonomic-skip',
]);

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
