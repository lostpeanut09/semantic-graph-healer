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
import type { CircuitBreaker } from './breaker';
import type {
	BreadcrumbsSnapshotEdge,
	IntegrationError,
	IntegrationPort,
	IntegrationResult,
} from './ports';

/** The one adapter name every error carries. */
const BREADCRUMBS = 'breadcrumbs' as const;

/** Hard caps on everything read out of Breadcrumbs (T-12-13, T-12-14). */
export const BREADCRUMBS_LIMITS = Object.freeze({
	edgesPerPath: 1000,
	issues: 20,
	fieldGroups: 100,
	fieldsPerGroup: 100,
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

const CANONICAL_LABELS: ReadonlySet<string> = new Set<string>(BREADCRUMBS_CANONICAL_LABELS);

/** Plural field-group spellings that still name one canonical direction. */
const LABEL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
	ups: 'up',
	downs: 'down',
	nexts: 'next',
	prevs: 'prev',
	sames: 'same',
	parents: 'parent',
	children: 'child',
});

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

function normalizeLabel(raw: string): string {
	return raw.trim().toLowerCase();
}

function canonicalFrom(container: Readonly<Record<string, string>>, key: string): string | undefined {
	return Object.prototype.hasOwnProperty.call(container, key) ? container[key] : undefined;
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
	if (typeof raw !== 'string') return null;
	const normalized = normalizeLabel(raw);
	if (CANONICAL_LABELS.has(normalized)) return normalized;
	const alias = canonicalFrom(LABEL_ALIASES, normalized);
	if (alias !== undefined) return alias;
	for (const group of fieldGroups) {
		const fields = isArrayValue(group?.fields) ? group.fields : [];
		const contained = fields.some(
			(field) => typeof field === 'string' && normalizeLabel(field) === normalized,
		);
		if (!contained) continue;
		const groupLabel = typeof group.label === 'string' ? normalizeLabel(group.label) : '';
		if (CANONICAL_LABELS.has(groupLabel)) return groupLabel;
		const groupAlias = canonicalFrom(LABEL_ALIASES, groupLabel);
		if (groupAlias !== undefined) return groupAlias;
	}
	return null;
}

/** Bounded inferred confidence: 0.8 at round 0 falling to the 0.6 floor by round 4. */
export function breadcrumbsInferredConfidence(round: number): number {
	const bounded = Number.isFinite(round) && round > 0 ? Math.min(round, 4) : 0;
	// Integer hundredths keep the ladder exact: 80, 75, 70, 65, 60 -> 0.8..0.6.
	return Math.min(0.8, Math.max(0.6, (80 - 5 * bounded) / 100));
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
	const fieldGroups = isArrayValue(options.fieldGroups) ? options.fieldGroups : [];
	if (!isArrayValue(records)) return [];
	const mapped: TypedEdge[] = [];
	const length = arrayLength(records);
	for (let index = 0; index < length; index += 1) {
		const entry = safeGet(records, String(index));
		if (!isReachable(entry)) continue;
		const record = entry as BreadcrumbsSnapshotEdge;
		const source = typeof record.sourcePath === 'string' ? record.sourcePath.trim() : '';
		const target = typeof record.targetPath === 'string' ? record.targetPath.trim() : '';
		if (source === '' || target === '' || source === target) continue;
		const rawLabel = typeof record.edgeType === 'string' ? record.edgeType : '';
		const canonical = canonicalBreadcrumbsLabel(rawLabel, fieldGroups);
		const round =
			typeof record.round === 'number' && Number.isFinite(record.round) && record.round > 0
				? record.round
				: 0;
		const explicit = record.explicit === true && round === 0;
		mapped.push({
			source,
			target,
			kind: explicit ? 'explicit' : 'inferred',
			confidence: explicit ? 1 : breadcrumbsInferredConfidence(round),
			linktext: rawLabel,
			provenance: 'integration',
			provenanceKey: canonical ?? normalizeLabel(rawLabel),
			resolved: true,
		});
	}
	return mergeEdges(mapped, []);
}

function safeGet(value: unknown, key: string): unknown {
	try {
		if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
			return (value as Record<string, unknown>)[key];
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function isReachable(value: unknown): boolean {
	return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/** `Array.isArray` that a revoked proxy cannot turn into a throw. */
function isArrayValue(value: unknown): value is readonly unknown[] {
	try {
		return Array.isArray(value);
	} catch {
		return false;
	}
}

/** A length read that a hostile array proxy cannot turn into a throw. */
function arrayLength(value: readonly unknown[]): number {
	try {
		return value.length;
	} catch {
		return 0;
	}
}

/** One-line human text for an unknown cause without ever invoking hostile code. */
function messageOf(cause: unknown): string {
	if (typeof cause === 'string') return cause;
	if (cause instanceof Error) return cause.message;
	try {
		const json = JSON.stringify(cause);
		if (typeof json === 'string') return json.slice(0, 500);
	} catch {
		// Hostile toJSON/getter: fall through to the fixed text.
	}
	return 'unknown Breadcrumbs failure';
}

function parseError(path: string, issues: string[]): IntegrationError {
	return { kind: 'parse', adapter: BREADCRUMBS, path, issues };
}

function unavailable(detail: string): IntegrationError {
	return { kind: 'unavailable', adapter: BREADCRUMBS, detail };
}

/** Sentinel distinguishing a missing accessor from one that returned undefined. */
const MISSING = Symbol('missing-accessor');

/**
 * Reads one EdgeStruct accessor with its NoteGraph argument. The call is not
 * wrapped: its throw (a stale struct's "Revision mismatch") must reach the
 * snapshot's typed mapping.
 */
function readAccessor(struct: unknown, key: string, graph: unknown): unknown {
	const accessor = safeGet(struct, key);
	if (typeof accessor !== 'function') return MISSING;
	return (accessor as (graph: unknown) => unknown).call(struct, graph);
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
	const { api, graph, path } = options;
	if (typeof path !== 'string' || path.trim() === '') {
		return { ok: false, error: parseError('breadcrumbs:path', ['path is not a non-empty string']) };
	}
	if (!isReachable(api)) return { ok: false, error: unavailable('Breadcrumbs API is unavailable') };
	const getNeighbours = safeGet(api, 'get_neighbours');
	if (typeof getNeighbours !== 'function') {
		return { ok: false, error: unavailable('Breadcrumbs get_neighbours is not callable') };
	}

	let neighbours: unknown;
	try {
		neighbours = await (getNeighbours as (node: string) => unknown).call(api, path);
	} catch (cause) {
		return { ok: false, error: unavailable(messageOf(cause)) };
	}
	// A node with no outgoing edges is the documented normal empty answer.
	if (neighbours === undefined) return { ok: true, value: [] };
	if (!isReachable(neighbours)) {
		return { ok: false, error: parseError(path, ['EdgeList is not an object']) };
	}

	// From here on every read is synchronous: no await may sit between the
	// EdgeList retrieval and the EdgeStruct field capture (revision trap).
	let rawEdges: unknown;
	try {
		const getEdges = safeGet(neighbours, 'get_edges');
		const toArray = safeGet(neighbours, 'to_array');
		if (typeof getEdges === 'function') {
			rawEdges = (getEdges as () => unknown).call(neighbours);
		} else if (typeof toArray === 'function') {
			rawEdges = (toArray as () => unknown).call(neighbours);
		} else {
			return {
				ok: false,
				error: parseError(path, ['EdgeList exposes neither get_edges nor to_array']),
			};
		}
	} catch (cause) {
		return { ok: false, error: unavailable(messageOf(cause)) };
	}
	if (!isArrayValue(rawEdges)) {
		return { ok: false, error: parseError(path, ['edges is not an array']) };
	}

	const issues: string[] = [];
	const records: BreadcrumbsSnapshotEdge[] = [];
	const length = Math.min(arrayLength(rawEdges), BREADCRUMBS_LIMITS.edgesPerPath);
	for (let index = 0; index < length; index += 1) {
		const struct = safeGet(rawEdges, String(index));
		if (!isReachable(struct)) {
			issues.push(`edge[${index}] is not an object`);
			continue;
		}
		let edgeType: unknown;
		let sourcePath: unknown;
		let targetPath: unknown;
		let explicit: unknown;
		let round: unknown;
		try {
			edgeType = safeGet(struct, 'edge_type');
			sourcePath = readAccessor(struct, 'source_path', graph);
			targetPath = readAccessor(struct, 'target_path', graph);
			explicit = readAccessor(struct, 'explicit', graph);
			round = readAccessor(struct, 'round', graph);
		} catch (cause) {
			// A stale struct throws the WASM revision error: the whole list is
			// untrustworthy, so the snapshot degrades as one typed value.
			return { ok: false, error: unavailable(messageOf(cause)) };
		}
		if (typeof edgeType !== 'string' || edgeType === '') {
			issues.push(`edge[${index}].edge_type is not a non-empty string`);
			continue;
		}
		if (typeof sourcePath !== 'string') {
			issues.push(`edge[${index}].source_path is not a string`);
			continue;
		}
		if (typeof targetPath !== 'string') {
			issues.push(`edge[${index}].target_path is not a string`);
			continue;
		}
		if (typeof explicit !== 'boolean') {
			issues.push(`edge[${index}].explicit is not a boolean`);
			continue;
		}
		if (typeof round !== 'number' || !Number.isFinite(round) || round < 0) {
			issues.push(`edge[${index}].round is not a finite non-negative number`);
			continue;
		}
		records.push({ edgeType, sourcePath, targetPath, explicit, round });
	}
	if (issues.length > 0) {
		return { ok: false, error: parseError(path, issues.slice(0, BREADCRUMBS_LIMITS.issues)) };
	}
	records.sort(
		(left, right) =>
			compareCodeUnits(left.sourcePath, right.sourcePath) ||
			compareCodeUnits(left.targetPath, right.targetPath) ||
			compareCodeUnits(left.edgeType, right.edgeType) ||
			left.round - right.round,
	);
	return { ok: true, value: records };
}

/** Locale-independent code-unit ordering (never `localeCompare`). */
function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/** The Breadcrumbs edge port: identity, readiness probe and one read-only call. */
export interface BreadcrumbsAdapter extends IntegrationPort {
	readonly name: 'breadcrumbs';
	edgesForPath(path: string): Promise<IntegrationResult<readonly TypedEdge[]>>;
}

/** Dependencies for the Breadcrumbs edge adapter: plugin surface, breaker and field groups. */
export interface BreadcrumbsAdapterDeps {
	readonly plugin: unknown;
	readonly breaker: CircuitBreaker;
	readonly fieldGroups?: readonly BreadcrumbsFieldGroup[];
	/** Clock seam reserved for callers that also construct the breaker. */
	readonly now?: () => number;
}

/**
 * Internal carrier for a typed failure inside a breaker-protected operation:
 * throwing it makes the breaker count a real failure, and `mapAdapterError`
 * unwraps it back to the serializable IntegrationError before it can escape.
 */
class BreadcrumbsFailure extends Error {
	readonly integrationError: IntegrationError;

	constructor(integrationError: IntegrationError) {
		super(`${integrationError.kind}: ${BREADCRUMBS}`);
		this.name = 'BreadcrumbsFailure';
		this.integrationError = integrationError;
	}
}

function fail(error: IntegrationError): never {
	throw new BreadcrumbsFailure(error);
}

function mapAdapterError(cause: unknown): IntegrationError {
	if (cause instanceof BreadcrumbsFailure) return cause.integrationError;
	if (cause instanceof Error) return unavailable(cause.message);
	return unavailable(messageOf(cause));
}

/**
 * Resolves the two foreign surfaces once per call: the BCAPI object
 * (`plugin.api`, else the guarded `globalThis.BCAPI` fallback) and the
 * NoteGraph every EdgeStruct accessor takes (`plugin.graph`, else
 * `api.plugin.graph`). Guarded reads only - a hostile getter reads as absent.
 */
function resolveBreadcrumbsSurfaces(plugin: unknown): { api: unknown; graph: unknown } {
	let api = safeGet(plugin, 'api');
	if (!isReachable(api)) api = safeGet(globalThis, 'BCAPI');
	const graph = safeGet(plugin, 'graph') ?? safeGet(safeGet(api, 'plugin'), 'graph');
	return { api, graph };
}

/**
 * Reads the BCAPI `field_groups` container into plain field groups through
 * guarded gets only: a hostile getter reads as absent, non-string labels and
 * fields are dropped, and both the group count and each group's field count are
 * bounded by {@link BREADCRUMBS_LIMITS}. The flat `fields` container stays a
 * readiness-probe concern - canonical labels resolve without it.
 */
export function readBreadcrumbsFieldGroups(plugin: unknown): BreadcrumbsFieldGroup[] {
	const { api } = resolveBreadcrumbsSurfaces(plugin);
	const groups = safeGet(api, 'field_groups');
	if (!isArrayValue(groups)) return [];
	const normalized: BreadcrumbsFieldGroup[] = [];
	const groupCount = Math.min(arrayLength(groups), BREADCRUMBS_LIMITS.fieldGroups);
	for (let index = 0; index < groupCount; index += 1) {
		const group = safeGet(groups, String(index));
		if (!isReachable(group)) continue;
		const label = safeGet(group, 'label');
		if (typeof label !== 'string' || label.trim() === '') continue;
		const rawFields = safeGet(group, 'fields');
		if (!isArrayValue(rawFields)) continue;
		const fields: string[] = [];
		const fieldCount = Math.min(arrayLength(rawFields), BREADCRUMBS_LIMITS.fieldsPerGroup);
		for (let fieldIndex = 0; fieldIndex < fieldCount; fieldIndex += 1) {
			const field = safeGet(rawFields, String(fieldIndex));
			if (typeof field === 'string' && field.trim() !== '') fields.push(field);
		}
		if (fields.length > 0) normalized.push({ label, fields });
	}
	return normalized;
}

class BreadcrumbsEdgeAdapter implements BreadcrumbsAdapter {
	readonly name = BREADCRUMBS;
	private readonly plugin: unknown;
	private readonly breaker: CircuitBreaker;
	private readonly fieldGroups: readonly BreadcrumbsFieldGroup[];

	constructor(deps: BreadcrumbsAdapterDeps) {
		this.plugin = deps.plugin;
		this.breaker = deps.breaker;
		this.fieldGroups = deps.fieldGroups ?? [];
	}

	/** Readiness probe: a reachable BCAPI surface with callable get_neighbours. */
	isAvailable(): boolean {
		const { api } = resolveBreadcrumbsSurfaces(this.plugin);
		return isReachable(api) && typeof safeGet(api, 'get_neighbours') === 'function';
	}

	async edgesForPath(path: string): Promise<IntegrationResult<readonly TypedEdge[]>> {
		if (typeof path !== 'string' || path.trim() === '') {
			return {
				ok: false,
				error: parseError('breadcrumbs:path', ['path is not a non-empty string']),
			};
		}
		return this.breaker.execute<readonly TypedEdge[]>(async () => {
			const { api, graph } = resolveBreadcrumbsSurfaces(this.plugin);
			const snapshot = await snapshotBreadcrumbs({ api, graph, path });
			if (!snapshot.ok) fail(snapshot.error);
			return mapBreadcrumbsEdges(snapshot.value, { fieldGroups: this.fieldGroups });
		}, mapAdapterError);
	}
}

/** Builds the breaker-wrapped Breadcrumbs edge adapter. */
export function createBreadcrumbsAdapter(deps: BreadcrumbsAdapterDeps): BreadcrumbsAdapter {
	return new BreadcrumbsEdgeAdapter(deps);
}
