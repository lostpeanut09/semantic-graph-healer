/**
 * One analysis pass: project the graph once, choose the rank method from the
 * density guard, run the kernel and hand everything to the report assembler.
 */
import type { NoteFacts } from '../../model/noteFacts';
import { detectCommunities } from '../detection/communities';
import type { GraphView } from '../detection/graphView';
import { densityRatioOf } from '../detection/health';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import { buildDirectedCsr } from './csr';
import { degreeCentrality, pageRank, topAuthorities } from './pagerank';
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
}

/**
 * Runs the whole evidence pass: one CSR projection, the density-guarded rank
 * choice (degree fallback above the ratio, power iteration below), the
 * deterministic authority cut and one assembled report.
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
	return assembleAnalysisReport({
		graph,
		communities: detectCommunities(graph),
		rank,
		authorities,
		method,
		now: input.now ?? resolved.now,
	});
}
