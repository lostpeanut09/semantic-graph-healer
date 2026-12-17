/**
 * Read-only Breadcrumbs 4.x edge adapter (INT-04).
 *
 * Breadcrumbs is optional and capability-detected: this module never imports
 * the plugin, only reads a structural BCAPI surface, and every foreign WASM
 * value it touches is treated as untrusted. `snapshotBreadcrumbs` snaps the
 * EdgeStruct accessors into plain records synchronously (a retained struct
 * throws "Revision mismatch" after any graph rebuild); `mapBreadcrumbsEdges`
 * maps canonical direction labels to provenance keys and bounds inferred
 * confidence. Structural fakes only in tests - no real ecosystem plugin runs.
 */
import { mergeEdges } from '../model/graph';
import type { TypedEdge } from '../model/graph';
import type {
	BreadcrumbsSnapshotEdge,
	IntegrationError,
	IntegrationResult,
} from './ports';

/** The one adapter name every error carries. */
const BREADCRUMBS = 'breadcrumbs' as const;

/** Hard caps on everything read out of Breadcrumbs (T-12-13, T-12-14). */
export const BREADCRUMBS_LIMITS = Object.freeze({
	edgesPerPath: 1000,
	issues: 20,
});

/** Canonical direction labels shared with the detector hierarchy vocabulary. */
export const BREADCRUMBS_CANONICAL_LABELS = Object.freeze([
	'up',
	'down',
	'next',
	'prev',
	'same',
	'parent',
	'child',
] as const);

/** One Breadcrumbs field group: a group label over the field labels it contains. */
export interface BreadcrumbsFieldGroup {
	readonly label: string;
	readonly fields: readonly string[];
}

/** Options for the pure snapshot-to-edge mapping. */
export interface BreadcrumbsMapOptions {
	readonly fieldGroups?: readonly BreadcrumbsFieldGroup[];
}

/** One snapshot request: the BCAPI surface, the NoteGraph and the source path. */
export interface BreadcrumbsSnapshotOptions {
	readonly api: unknown;
	readonly graph?: unknown;
	readonly path: string;
}

/**
 * Resolves one Breadcrumbs edge label to a canonical direction label
 * (`up/down/next/prev/same/parent/child`), first directly, then through the
 * field-group that contains it. Returns null when the label is unmapped, so
 * callers keep it raw and inert instead of claiming a hierarchy meaning.
 */
export function canonicalBreadcrumbsLabel(
	raw: string,
	fieldGroups: readonly BreadcrumbsFieldGroup[] = [],
): string | null {
	void raw;
	void fieldGroups;
	return null;
}

/**
 * Maps plain snapshot records to TypedEdges: explicit round-0 edges stay
 * explicit at confidence 1.0, implied/derived edges become inferred with
 * confidence clamped to 0.6-0.8, self loops and unresolved entries are
 * dropped, and the result is deduped deterministically.
 */
export function mapBreadcrumbsEdges(
	records: readonly BreadcrumbsSnapshotEdge[],
	options: BreadcrumbsMapOptions = {},
): TypedEdge[] {
	void records;
	void options;
	return [];
}

/**
 * Snapshots one path's outgoing Breadcrumbs edges into plain records:
 * `get_neighbours(path)` is awaited, then every EdgeStruct accessor is read
 * synchronously with no further await, bounded to {@link BREADCRUMBS_LIMITS}
 * edges and sorted deterministically. Throws never escape: stale WASM structs
 * map to `unavailable`, malformed shapes to `parse`.
 */
export async function snapshotBreadcrumbs(
	options: BreadcrumbsSnapshotOptions,
): Promise<IntegrationResult<readonly BreadcrumbsSnapshotEdge[]>> {
	void options;
	const error: IntegrationError = {
		kind: 'unavailable',
		adapter: BREADCRUMBS,
		detail: 'Breadcrumbs snapshot is not implemented',
	};
	return { ok: false, error };
}
