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
import { DEFAULT_TRANSPORT_BUDGETS } from './constants';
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
	TransportBudgets,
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
	/** Transport row budgets; the shipped defaults when omitted. */
	readonly budgets?: TransportBudgets;
	readonly now: number;
}

/** Hostile input is not a score: a non-finite rank coerces to 0, like every other kernel. */
function finiteScore(value: number): number {
	return Number.isFinite(value) ? value : 0;
}

/**
 * Truncates one list to its transport budget. The selection order is the one
 * documented order - `(score desc, path asc)` - so the same input always drops
 * the same rows (T-06-24); the surviving rows keep the list's own order, and
 * the flag is true only when rows were actually dropped.
 */
export function truncateByBudget<T>(
	rows: readonly T[],
	budget: number,
	rankOf: (row: T) => { score: number; path: string },
): { rows: readonly T[]; truncated: boolean } {
	const limit = Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 0;
	if (rows.length <= limit) return { rows: [...rows], truncated: false };
	const ranked = rows
		.map((row, index) => ({ index, ...rankOf(row) }))
		.sort(
			(a, b) =>
				finiteScore(b.score) - finiteScore(a.score) ||
				compareCodeUnits(a.path, b.path) ||
				a.index - b.index,
		);
	const kept = new Set(ranked.slice(0, limit).map((entry) => entry.index));
	return { rows: rows.filter((_, index) => kept.has(index)), truncated: true };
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
 * ratio, never the rounded one), mirrors centrality into the metric records,
 * emits one centrality record per note and then applies one transport row
 * budget per list - the only truncation point in the pass (T-06-23).
 */
export function assembleAnalysisReport(input: AssembleAnalysisReportInput): AnalysisReport {
	const { graph, communities, rank, centrality, triangles, clustering, method, now } = input;
	const budgets = input.budgets ?? DEFAULT_TRANSPORT_BUDGETS;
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
	// Re-sorting by the rounded score can collapse the kernel's order (rounding
	// ties, path tie-breaks), so the rank field is renumbered from the final
	// position - the type documents rank as the 1-based position, and a record
	// must never contradict where it actually sits.
	const authorities = rankAuthorities(input.authorities).map((record, position) => ({
		...record,
		rank: position + 1,
	}));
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
		// The cut's full size: the summary rolls up the graph, while
		// `truncated.authorities` says what the transport budget dropped.
		authorityCount: authorities.length,
		pageRankMethod: method,
		betweennessMethod: centrality.method,
		clusteringGlobal: round3(clustering.globalCoefficient),
		generatedAt: now,
	};
	// One budget per list, applied after every per-note cap: a cap bounds one
	// row, the budget bounds the report (A8, Pitfall 6). Each list ranks by the
	// score it is already ordered by - the record's own headline value.
	const authorityCut = truncateByBudget(authorities, budgets.authorities, (row) => ({
		score: row.score,
		path: row.path,
	}));
	const centralityCut = truncateByBudget(centralityRecords, budgets.centrality, (row) => ({
		score: row.betweenness,
		path: row.path,
	}));
	const clusteringCut = truncateByBudget(clusteringRecords, budgets.clustering, (row) => ({
		score: row.local,
		path: row.path,
	}));
	const cocitationCut = truncateByBudget(
		[...input.cocitation].sort((a, b) => compareCodeUnits(a.path, b.path)),
		budgets.cocitation,
		(row) => ({ score: row.maxScore, path: row.path }),
	);
	const similarityCut = truncateByBudget(similarityRows, budgets.similarities, (row) => ({
		score: row.partners[0]?.score ?? 0,
		path: row.path,
	}));
	const predictionCut = truncateByBudget(predictionRows, budgets.predictions, (row) => ({
		score: row.candidates[0]?.blended ?? 0,
		path: row.path,
	}));
	const mocCut = truncateByBudget(mocRows, budgets.mocSuggestions, (row) => ({
		score: row.score,
		path: row.suggestedTitle,
	}));
	const metricsCut = truncateByBudget(
		computeMetrics(graph, communities, analysisValues),
		budgets.metrics,
		(row) => ({ score: row.pageRank ?? row.betweenness ?? row.degree, path: row.path }),
	);
	return {
		summary,
		authorities: authorityCut.rows,
		metrics: metricsCut.rows,
		centrality: centralityCut.rows,
		clustering: clusteringCut.rows,
		cocitation: cocitationCut.rows,
		similarities: similarityCut.rows,
		predictions: predictionCut.rows,
		mocSuggestions: mocCut.rows,
		truncated: {
			authorities: authorityCut.truncated,
			centrality: centralityCut.truncated,
			clustering: clusteringCut.truncated,
			cocitation: cocitationCut.truncated,
			mocSuggestions: mocCut.truncated,
			predictions: predictionCut.truncated,
			similarities: similarityCut.truncated,
			metrics: metricsCut.truncated,
		},
	};
}
