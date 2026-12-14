/**
 * One analysis pass: project the graph once, choose the rank method from the
 * density guard, run the kernels and hand everything to the report assembler.
 */
import type { NoteFacts } from '../../model/noteFacts';
import { detectCommunities } from '../detection/communities';
import type { GraphView } from '../detection/graphView';
import { densityRatioOf } from '../detection/health';
import {
	brandesBetweenness,
	harmonicCloseness,
	resolveCentralityPlan,
	selectPivots,
	type CentralityStats,
} from './betweenness';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import { buildDirectedCsr, buildUndirectedCsr } from './csr';
import { degreeCentrality, pageRank, topAuthorities } from './pagerank';
import { projectUndirected } from './projection';
import { assembleAnalysisReport } from './report';
import {
	resolveAnalysisOptions,
	type AnalysisOptions,
	type AnalysisReport,
	type PageRankMethod,
} from './types';

/** Everything one analysis pass reads: the graph, its facts and the injected knobs. */
export interface AnalysisInput {
	readonly graph: GraphView;
	readonly notes: ReadonlyMap<string, NoteFacts>;
	readonly options?: AnalysisOptions;
	readonly constants?: AnalysisConstants;
	/** Explicit clock stamp; wins over `options.now` so a test pins every timestamp. */
	readonly now?: number;
	/** Precomputed partition; the worker injects its memoized one, tests may omit it. */
	readonly communities?: ReadonlyMap<string, number>;
}

/**
 * Runs the whole evidence pass: one CSR projection, the density-guarded rank
 * choice (degree fallback above the ratio, power iteration below), the
 * deterministic authority cut, one centrality computation (shared projection,
 * one plan, one pivot set feeding both kernels) and one assembled report.
 */
export function runAnalysis(input: AnalysisInput): AnalysisReport {
	const graph = input.graph;
	const constants = input.constants ?? DEFAULT_ANALYSIS_CONSTANTS;
	const resolved = resolveAnalysisOptions(input.options, constants);
	const csr = buildDirectedCsr(graph);
	// The guard is a ratio over possible ordered pairs, so a tiny graph trips it
	// easily: on a near-complete graph the iteration is edge-bound but degrees
	// are linear, which is exactly when the fallback wins (T-06-02, T-06-29).
	const method: PageRankMethod =
		densityRatioOf(csr.paths.length, graph.logicalEdgeCount) > constants.pageRank.densityFallback
			? 'degree-fallback'
			: 'power-iteration';
	const kernelConstants: AnalysisConstants = {
		...constants,
		pageRank: {
			...constants.pageRank,
			damping: resolved.pageRankDamping,
			maxIterations: resolved.pageRankMaxIterations,
		},
	};
	const rank =
		method === 'degree-fallback' ? degreeCentrality(csr) : pageRank(csr, kernelConstants);
	const authorities = topAuthorities(csr, rank, constants.pageRank.authorityShare);

	// Centrality runs once per pass: one undirected projection, one CSR, one
	// plan and one sorted pivot set feeding both kernels (T-06-04).
	const notes = csr.paths.length;
	const projection = projectUndirected(graph);
	const plan = resolveCentralityPlan(
		notes,
		projection.edgeCount,
		densityRatioOf(notes, graph.logicalEdgeCount),
		constants,
	);
	const pivots = selectPivots(notes, plan.pivots, constants.pivotSeed);
	const undirected = buildUndirectedCsr(graph, projection);
	const centrality: CentralityStats = {
		betweenness: brandesBetweenness(undirected, pivots),
		closeness: harmonicCloseness(undirected, pivots),
		method: plan.method,
	};

	return assembleAnalysisReport({
		graph,
		communities: input.communities ?? detectCommunities(graph),
		rank,
		authorities,
		method,
		centrality,
		now: input.now ?? resolved.now,
	});
}
