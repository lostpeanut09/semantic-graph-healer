/**
 * One analysis pass: project the graph once, choose the rank method from the
 * density guard, run the kernels and hand everything to the report assembler.
 */
import type { NoteFacts } from '../../model/noteFacts';
import { detectCommunities } from '../detection/communities';
import type { GraphView } from '../detection/graphView';
import { densityRatioOf } from '../detection/health';
import { compareCodeUnits } from '../detection/id';
import {
	brandesBetweenness,
	harmonicCloseness,
	resolveCentralityPlan,
	selectPivots,
	type CentralityStats,
} from './betweenness';
import { expandCandidates } from './candidates';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import { computeCocitation } from './cocitation';
import { buildDirectedCsr, buildUndirectedCsr } from './csr';
import { suggestMocs } from './moc';
import { degreeCentrality, pageRank, topAuthorities } from './pagerank';
import { blendCandidates } from './prediction';
import { projectUndirected, type UndirectedProjection } from './projection';
import { buildRankingLookup, type RankingLookup } from './ranking';
import { assembleAnalysisReport } from './report';
import { adamicAdarIndex, jaccardIndex, resourceAllocationIndex } from './similarity';
import { clusteringCoefficients, triangleCounts } from './triangles';
import {
	resolveAnalysisOptions,
	type AnalysisOptions,
	type AnalysisReport,
	type PageRankMethod,
	type PredictionRecord,
	type SimilarityRecord,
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
 * The per-note Jaccard record: one shared candidate pass per note, scored
 * only on the candidates it produced (never on all pairs), ordered by
 * (score desc, path asc) and capped at `similarityPartnerCap`. A note without
 * a kept partner has no row.
 */
function similarityRecords(
	projection: UndirectedProjection,
	constants: AnalysisConstants,
): SimilarityRecord[] {
	const records: SimilarityRecord[] = [];
	for (const [note, neighbours] of projection.adjacency) {
		const partners = expandCandidates(note, neighbours, projection, constants)
			.map((candidate) => ({
				path: candidate.path,
				score: jaccardIndex(neighbours, projection.adjacency.get(candidate.path) ?? []),
			}))
			.sort((a, b) => b.score - a.score || compareCodeUnits(a.path, b.path))
			.slice(0, constants.similarityPartnerCap);
		if (partners.length > 0) records.push({ path: note, partners });
	}
	return records;
}

/**
 * The per-note prediction record: one shared candidate pass per note, the
 * three neighbour-set indices scored only on its bounded output, the blend
 * normalized within the list and ordered through the one ranking helper, then
 * capped at `predictionMaxCandidates`. Notes without a candidate have no row,
 * which - with the cap - is what bounds the list (T-06-17).
 */
function predictionRecords(
	projection: UndirectedProjection,
	lookup: RankingLookup,
	constants: AnalysisConstants,
): PredictionRecord[] {
	const records: PredictionRecord[] = [];
	for (const [note, neighbours] of projection.adjacency) {
		const candidates = expandCandidates(note, neighbours, projection, constants);
		if (candidates.length === 0) continue;
		const raw = candidates.map((candidate) => {
			const other = projection.adjacency.get(candidate.path) ?? [];
			const common = intersectSorted(neighbours, other);
			return {
				path: candidate.path,
				jaccard: jaccardIndex(neighbours, other),
				adamicAdar: adamicAdarIndex(common, projection.degree),
				resourceAllocation: resourceAllocationIndex(common, projection.degree),
			};
		});
		const blended = blendCandidates(raw, lookup, constants.predictionWeights).slice(
			0,
			constants.predictionMaxCandidates,
		);
		if (blended.length > 0) records.push({ path: note, candidates: blended });
	}
	return records;
}

/** Intersection of two sorted neighbour lists in one linear merge (the projection guarantees order). */
function intersectSorted(a: readonly string[], b: readonly string[]): string[] {
	const common: string[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		const order = compareCodeUnits(a[i]!, b[j]!);
		if (order === 0) {
			common.push(a[i]!);
			i += 1;
			j += 1;
		} else if (order < 0) {
			i += 1;
		} else {
			j += 1;
		}
	}
	return common;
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
	const authorities = topAuthorities(csr, rank, constants.pageRank.authorityShare, constants.roundTo);

	// Centrality runs once per pass: one undirected projection, one CSR, one
	// plan and one sorted pivot set feeding both kernels (T-06-04). The guard
	// measures the projection the BFS actually walks: for one-way links that is
	// twice the directed ratio, so passing the directed density would make the
	// guard up to 2x less sensitive than its threshold implies.
	const notes = csr.paths.length;
	const projection = projectUndirected(graph);
	const undirectedDensity =
		notes > 1 ? projection.edgeCount / ((notes * (notes - 1)) / 2) : 0;
	const plan = resolveCentralityPlan(
		notes,
		projection.edgeCount,
		undirectedDensity,
		constants,
	);
	const pivots = selectPivots(notes, plan.pivots, constants.pivotSeed);
	const undirected = buildUndirectedCsr(graph, projection);
	const centrality: CentralityStats = {
		betweenness: brandesBetweenness(undirected, pivots),
		closeness: harmonicCloseness(undirected, pivots),
		method: plan.method,
	};

	// Clustering reads the same undirected CSR the centrality pass already
	// built, and co-citation ranks partners through the same lookup every
	// candidate list uses (path -> rank over the chosen rank vector).
	const triangles = triangleCounts(undirected);
	const clustering = clusteringCoefficients(undirected, triangles);
	const rankByPath = new Map<string, number>();
	for (let position = 0; position < csr.paths.length; position++) {
		rankByPath.set(csr.paths[position]!, rank[position]!);
	}
	const lookup = buildRankingLookup(input.notes, rankByPath);
	const cocitation = computeCocitation(graph, lookup, kernelConstants);

	// The similarity record reuses the centrality projection and the one shared
	// candidate pass: Jaccard is only ever evaluated on bounded candidates (T-06-13).
	const similarities = similarityRecords(projection, constants);

	// Prediction reuses the same pass and the same lookup: the blend is normalized
	// within each note's candidates before HTR orders them (ANL-06).
	const predictions = predictionRecords(projection, lookup, constants);

	// MOC suggestions read the same canonical partition the report carries and
	// the same lookup every candidate list uses; the memoized partition is never
	// recomputed here (ANL-03).
	const communities = input.communities ?? detectCommunities(graph);
	const mocSuggestions = suggestMocs({
		graph,
		notes: input.notes,
		communities,
		lookup,
		constants,
	});

	return assembleAnalysisReport({
		graph,
		communities,
		rank,
		authorities,
		method,
		centrality,
		triangles,
		clustering,
		cocitation,
		similarities,
		predictions,
		mocSuggestions,
		now: input.now ?? resolved.now,
	});
}
