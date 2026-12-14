/**
 * The pure analysis core: a thin adjacency-map index that runs inside the
 * worker. It imports nothing from `zod` or `obsidian` at runtime (A4).
 */
import { runAnalysis } from '../core/analysis/analyze';
import type { AnalysisOptions, AnalysisReport } from '../core/analysis/types';
import { detectCommunities } from '../core/detection/communities';
import { createDetectionContext } from '../core/detection/context';
import { createGraphView, type GraphView } from '../core/detection/graphView';
import { runDetection } from '../core/detection/registry';
import type { DetectionOptions, DetectionReport } from '../core/detection/types';
import type { TypedEdge } from '../model/graph';
import type { NoteFacts } from '../model/noteFacts';
import type { GraphDelta, GraphStats } from '../ports/graphEngine';
import type { ParsedRequest, ParsedResponse } from './workerProtocol';

/**
 * The worker's incremental graph state: per-note edge contributions plus out/in
 * adjacency maps - and the note facts detectors read beside them.
 */
export interface AnalysisState {
	readonly noteEdges: Map<string, readonly TypedEdge[]>;
	readonly outAdjacency: Map<string, Set<string>>;
	readonly inAdjacency: Map<string, Set<string>>;
	readonly noteFacts: Map<string, NoteFacts>;
}

/**
 * Counters are derived bookkeeping kept beside the public maps rather than on
 * the exported contract: `graphStats` is the only reader, so `AnalysisState`
 * stays exactly the adjacency surface later plans import.
 */
interface AnalysisCounters {
	nodes: number;
	edges: number;
	unresolved: number;
}

const countersByState = new WeakMap<AnalysisState, AnalysisCounters>();

function countersOf(state: AnalysisState): AnalysisCounters {
	let counters = countersByState.get(state);
	if (!counters) {
		counters = { nodes: 0, edges: 0, unresolved: 0 };
		countersByState.set(state, counters);
	}
	return counters;
}

/**
 * Revisions are derived bookkeeping like the counters: `version` moves only on a
 * graph delta (topology), `factsRevision` only on a facts batch - a metadata
 * change must never invalidate the topology-keyed partition.
 */
interface StateRevision {
	version: number;
	factsRevision: number;
}

const revisionByState = new WeakMap<AnalysisState, StateRevision>();

function revisionOf(state: AnalysisState): StateRevision {
	let revision = revisionByState.get(state);
	if (!revision) {
		revision = { version: 0, factsRevision: 0 };
		revisionByState.set(state, revision);
	}
	return revision;
}

/** Creates an empty AnalysisState with its derived counters initialized lazily. */
export function createAnalysisState(): AnalysisState {
	return {
		noteEdges: new Map(),
		outAdjacency: new Map(),
		inAdjacency: new Map(),
		noteFacts: new Map(),
	};
}

/** Drops a note's whole contribution: its edges, its adjacency entries, its counters. */
function removeNote(state: AnalysisState, counters: AnalysisCounters, path: string): void {
	const previous = state.noteEdges.get(path);
	if (!previous) return;
	for (const edge of previous) {
		if (edge.target === null) {
			counters.unresolved -= 1;
			continue;
		}
		const incoming = state.inAdjacency.get(edge.target);
		incoming?.delete(path);
		if (incoming && incoming.size === 0) state.inAdjacency.delete(edge.target);
	}
	// Outgoing adjacency is keyed by the note itself, so the whole set goes away.
	state.outAdjacency.delete(path);
	state.noteEdges.delete(path);
	counters.edges -= previous.length;
	counters.nodes -= 1;
}

/** Adds a note's contribution, replacing nothing (the caller removed it first). */
function addNote(
	state: AnalysisState,
	counters: AnalysisCounters,
	path: string,
	edges: readonly TypedEdge[],
): void {
	state.noteEdges.set(path, edges);
	counters.nodes += 1;
	const outgoing = new Set<string>();
	for (const edge of edges) {
		if (edge.target === null) {
			counters.unresolved += 1;
			continue;
		}
		outgoing.add(edge.target);
		let incoming = state.inAdjacency.get(edge.target);
		if (!incoming) {
			incoming = new Set();
			state.inAdjacency.set(edge.target, incoming);
		}
		incoming.add(path);
	}
	if (outgoing.size > 0) state.outAdjacency.set(path, outgoing);
	counters.edges += edges.length;
}

/**
 * Applies a delta incrementally: a re-upserted note loses its old contribution
 * first, so applying the same delta twice is idempotent; deletes are processed
 * before upserts, so a path in both ends up indexed. A deleted note's facts go
 * with its edges: nothing may keep reporting a path the vault no longer has.
 */
export function applyDelta(state: AnalysisState, delta: GraphDelta): GraphStats {
	const counters = countersOf(state);
	for (const path of delta.deletes) {
		removeNote(state, counters, path);
		state.noteFacts.delete(path);
	}
	for (const upsert of delta.upserts) {
		removeNote(state, counters, upsert.path);
		addNote(state, counters, upsert.path, upsert.edges);
	}
	// Only a delta moves topology: the partition cache keys on this version.
	if (delta.deletes.length > 0 || delta.upserts.length > 0) revisionOf(state).version += 1;
	return graphStats(state);
}

/**
 * Applies a batch of note facts beside the adjacency maps: last write wins per
 * path, and the counters never move - facts are metadata, not edges.
 */
export function applyFactsToState(state: AnalysisState, notes: readonly NoteFacts[]): GraphStats {
	for (const note of notes) state.noteFacts.set(note.path, note);
	// Facts never move topology, but the report consumes them: its cache keys on this.
	if (notes.length > 0) revisionOf(state).factsRevision += 1;
	return graphStats(state);
}

/** O(1): reads the maintained counters, never walks the maps. */
export function graphStats(state: AnalysisState): GraphStats {
	const counters = countersOf(state);
	return { nodes: counters.nodes, edges: counters.edges, unresolved: counters.unresolved };
}

/** The last partition per state, keyed by the graph version it was computed from. */
const partitionByState = new WeakMap<
	AnalysisState,
	{ version: number; partition: Map<string, number> }
>();

/**
 * The memoized community partition for the state's current graph version.
 *
 * Facts never invalidate it: the partition depends on topology only. A topology
 * change bumps the version in `applyDelta`, so the next call recomputes.
 */
export function partitionFor(state: AnalysisState, graph: GraphView): ReadonlyMap<string, number> {
	const { version } = revisionOf(state);
	const cached = partitionByState.get(state);
	if (cached !== undefined && cached.version === version) return cached.partition;
	const partition = detectCommunities(graph);
	partitionByState.set(state, { version, partition });
	return partition;
}

/** The last analysis report per state, keyed by both revisions and the caller options. */
const reportByState = new WeakMap<
	AnalysisState,
	{ version: number; factsRevision: number; optionsKey: string; report: AnalysisReport }
>();

/** Options are part of the report cache key: a different stamp or damping must recompute. */
function optionsKeyOf(options: AnalysisOptions | undefined): string {
	return `${options?.pageRankDamping ?? ''}|${options?.pageRankMaxIterations ?? ''}|${options?.now ?? ''}`;
}

/**
 * Runs one detection pass over the current state - the single code path shared
 * by the worker's detect handler and the inline runner. An injected `now` stamp
 * wins; otherwise the clock is read here. The partition is memoized by graph
 * version, so a detect never pays Louvain twice for an unchanged graph.
 */
export function detectInState(state: AnalysisState, options: DetectionOptions = {}): DetectionReport {
	const graph = createGraphView(state);
	const context = createDetectionContext({
		graph,
		notes: state.noteFacts,
		communities: partitionFor(state, graph),
		options,
		now: options.now ?? Date.now(),
	});
	return runDetection(context);
}

/**
 * Runs one analysis pass over the current state - the single code path shared
 * by the worker's analyze handler and the inline runner. The GraphView is
 * built once here and the report assembler never sees the mutable state.
 *
 * The whole report is memoized on (version, factsRevision, options): an
 * unchanged graph returns the identical object, a topology delta or a facts
 * batch recomputes it, and the partition itself is shared with `detect`.
 */
export function analyzeInState(state: AnalysisState, options?: AnalysisOptions): AnalysisReport {
	const graph = createGraphView(state);
	const { version, factsRevision } = revisionOf(state);
	const optionsKey = optionsKeyOf(options);
	const cached = reportByState.get(state);
	if (
		cached !== undefined &&
		cached.version === version &&
		cached.factsRevision === factsRevision &&
		cached.optionsKey === optionsKey
	) {
		return cached.report;
	}
	const report = runAnalysis({
		graph,
		notes: state.noteFacts,
		options,
		communities: partitionFor(state, graph),
	});
	reportByState.set(state, { version, factsRevision, optionsKey, report });
	return report;
}

/** Dispatches a parsed request, always echoing its id. */
export function handleRequest(state: AnalysisState, request: ParsedRequest): ParsedResponse {
	switch (request.kind) {
		case 'ping':
			return { id: request.id, kind: 'ok', stats: graphStats(state) };
		case 'stats':
			return { id: request.id, kind: 'ok', stats: graphStats(state) };
		case 'apply':
			return { id: request.id, kind: 'ok', stats: applyDelta(state, request.payload) };
		case 'facts':
			return { id: request.id, kind: 'ok', stats: applyFactsToState(state, request.payload.notes) };
		case 'detect':
			return { id: request.id, kind: 'detected', report: detectInState(state, request.payload.options) };
		case 'analyze':
			return {
				id: request.id,
				kind: 'analyzed',
				report: analyzeInState(state, request.payload.options),
			};
		default: {
			// Unreachable for a validated request; kept so an unvalidated caller fails typed.
			const impossible = request as { id: number; kind: string };
			return {
				id: impossible.id,
				kind: 'error',
				error: { kind: 'vault', message: `Unknown worker request kind: ${impossible.kind}` },
			};
		}
	}
}
