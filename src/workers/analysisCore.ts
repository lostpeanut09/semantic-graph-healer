/**
 * The pure analysis core: a thin adjacency-map index that runs inside the
 * worker. It imports nothing from `zod` or `obsidian` at runtime (A4).
 */
import { runAnalysis } from '../core/analysis/analyze';
import type { AnalysisOptions, AnalysisReport } from '../core/analysis/types';
import { createDetectionContext } from '../core/detection/context';
import { createGraphView } from '../core/detection/graphView';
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
	return graphStats(state);
}

/**
 * Applies a batch of note facts beside the adjacency maps: last write wins per
 * path, and the counters never move - facts are metadata, not edges.
 */
export function applyFactsToState(state: AnalysisState, notes: readonly NoteFacts[]): GraphStats {
	for (const note of notes) state.noteFacts.set(note.path, note);
	return graphStats(state);
}

/** O(1): reads the maintained counters, never walks the maps. */
export function graphStats(state: AnalysisState): GraphStats {
	const counters = countersOf(state);
	return { nodes: counters.nodes, edges: counters.edges, unresolved: counters.unresolved };
}

/**
 * Runs one detection pass over the current state - the single code path shared
 * by the worker's detect handler and the inline runner. An injected `now` stamp
 * wins; otherwise the clock is read here.
 */
export function detectInState(state: AnalysisState, options: DetectionOptions = {}): DetectionReport {
	const context = createDetectionContext({
		graph: createGraphView(state),
		notes: state.noteFacts,
		options,
		now: options.now ?? Date.now(),
	});
	return runDetection(context);
}

/**
 * Runs one analysis pass over the current state - the single code path shared
 * by the worker's analyze handler and the inline runner. The GraphView is
 * built once here and the report assembler never sees the mutable state.
 */
export function analyzeInState(state: AnalysisState, options?: AnalysisOptions): AnalysisReport {
	const graph = createGraphView(state);
	return runAnalysis({ graph, notes: state.noteFacts, options });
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
