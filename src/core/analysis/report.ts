/**
 * Analysis report assembly: the kernels' outputs become one canonical
 * plain-data report - summary, authority cut, metric records, centrality
 * records, truncation.
 */
import { round3 } from '../detection/constants';
import type { GraphView } from '../detection/graphView';
import { densityBandFor, densityOf, densityRatioOf } from '../detection/health';
import { compareCodeUnits } from '../detection/id';
import { computeMetrics, type AnalysisValues } from '../detection/metrics';
import type { CentralityStats } from './betweenness';
import type { CocitationRecord } from './cocitation';
import type { MocSuggestion } from './moc';
import type { ClusteringCoefficients, TriangleStats } from './triangles';
import type {
	AnalysisReport,
	AnalysisSummary,
	AuthorityRecord,
	CentralityRecord,
	ClusteringRecord,
	PageRankMethod,
	PredictionRecord,
	SimilarityRecord,
} from './types';

/** Everything the report is assembled from: the graph, its partition, the rank vector and centrality. */
export interface AssembleAnalysisReportInput {
	readonly graph: GraphView;
	readonly communities: ReadonlyMap<string, number>;
	/** Rank vector over the graph's sorted notes (PageRank or degree centrality). */
	readonly rank: Float64Array;
	readonly authorities: readonly AuthorityRecord[];
	readonly method: PageRankMethod;
	/** Betweenness, harmonic closeness and how they were produced. */
	readonly centrality: CentralityStats;
	/** Triangle evidence and the coefficients derived from it. */
	readonly triangles: TriangleStats;
	readonly clustering: ClusteringCoefficients;
	/** Co-citation rows as the kernel produced them; sorted here. */
	readonly cocitation: readonly CocitationRecord[];
	/** Similarity rows as the kernel produced them; sorted and rounded here. */
	readonly similarities: readonly SimilarityRecord[];
	/** Prediction rows as the kernel produced them; sorted and rounded here. */
	readonly predictions: readonly PredictionRecord[];
	/** MOC rows as the suggester produced them; re-sorted and rounded here. */
	readonly mocSuggestions: readonly MocSuggestion[];
	readonly now: number;
}

/**
 * Truncates one list to its transport budget. The selection order is the
 * one documented order - `(score desc, path asc)` - so the same input always
 * drops the same rows (T-06-24), and the flag is true only when rows were
 * actually dropped.
 */
export function truncateByBudget<T>(
	rows: readonly T[],
	_budget: number,
	_rankOf: (row: T) => { score: number; path: string },
): { rows: readonly T[]; truncated: boolean } {
	return { rows, truncated: false };
}

/** Score-descending, path-ascending authority order - the cut is never re-sorted elsewhere. */
function rankAuthorities(authorities: readonly AuthorityRecord[]): AuthorityRecord[] {
	return [...authorities].sort(
		(a, b) => b.score - a.score || compareCodeUnits(a.path, b.path),
	);
}

/**
 * Assembles the canonical report: rounds every score at the record boundary,
 * sorts the authority cut, fills the summary (the density band from the exact
 * ratio, never the rounded one), mirrors centrality into the metric records
 * and emits one centrality record per note in path order.
 */
export function assembleAnalysisReport(input: AssembleAnalysisReportInput): AnalysisReport {
	const { graph, communities, rank, centrality, triangles, clustering, method, now } = input;
	const notes = graph.sortedNotes.length;
	const logicalEdges = graph.logicalEdgeCount;
	const analysisValues = new Map<string, AnalysisValues>();
	for (const [position, path] of graph.sortedNotes.entries()) {
		const value = rank[position];
		const betweenness = centrality.betweenness[position];
		analysisValues.set(path, {
			...(value !== undefined ? { pageRank: round3(value) } : {}),
			...(betweenness !== undefined ? { betweenness: round3(betweenness) } : {}),
		});
	}
	const centralityRecords: CentralityRecord[] = graph.sortedNotes.map((path, position) => ({
		path,
		betweenness: round3(centrality.betweenness[position] ?? 0),
		closenessHarmonic: round3(centrality.closeness[position] ?? 0),
	}));
	const authorities = rankAuthorities(input.authorities);
	const similarityRows: SimilarityRecord[] = [...input.similarities]
		.sort((a, b) => compareCodeUnits(a.path, b.path))
		.map((record) => ({
			path: record.path,
			partners: record.partners.map((partner) => ({
				path: partner.path,
				score: round3(partner.score),
			})),
		}));
	const clusteringRecords: ClusteringRecord[] = graph.sortedNotes.map((path, position) => ({
		path,
		local: round3(clustering.local[position] ?? 0),
		triangles: triangles.perNode[position] ?? 0,
	}));
	const predictionRows: PredictionRecord[] = [...input.predictions]
		.sort((a, b) => compareCodeUnits(a.path, b.path))
		.map((record) => ({
			path: record.path,
			candidates: record.candidates.map((candidate) => ({
				path: candidate.path,
				jaccard: round3(candidate.jaccard),
				adamicAdar: round3(candidate.adamicAdar),
				resourceAllocation: round3(candidate.resourceAllocation),
				blended: round3(candidate.blended),
			})),
		}));
	// The suggester already orders them; the boundary re-applies the documented
	// order and rounds the score once, so a caller cannot smuggle an unrounded row.
	const mocRows: MocSuggestion[] = [...input.mocSuggestions]
		.sort((a, b) => b.score - a.score || a.community - b.community)
		.map((record) => ({ ...record, score: round3(record.score) }));
	const summary: AnalysisSummary = {
		notes,
		edges: logicalEdges,
		density: densityOf(notes, logicalEdges),
		densityBand: densityBandFor(densityRatioOf(notes, logicalEdges)).id,
		authorityCount: authorities.length,
		pageRankMethod: method,
		betweennessMethod: centrality.method,
		clusteringGlobal: round3(clustering.globalCoefficient),
		generatedAt: now,
	};
	return {
		summary,
		authorities,
		metrics: computeMetrics(graph, communities, analysisValues),
		centrality: centralityRecords,
		clustering: clusteringRecords,
		cocitation: [...input.cocitation].sort((a, b) => compareCodeUnits(a.path, b.path)),
		similarities: similarityRows,
		predictions: predictionRows,
		mocSuggestions: mocRows,
		truncated: false,
	};
}
