/**
 * MOC suggestions: every community of 5 or more members becomes one
 * create-moc suggestion with HTR-ranked, capped members and a deterministic
 * title.
 *
 * This is analysis data, not a detector finding: the decision of *which*
 * clusters deserve a MOC belongs with the ranking surfaces, while Phase 08
 * (REP-10) owns executing the payload against the vault.
 */
import type { NoteFacts } from '../../model/noteFacts';
import type { GraphView } from '../detection/graphView';
import type { AnalysisConstants } from './constants';
import type { RankingLookup } from './ranking';

/** One community worth a MOC: ranked members, the full size and a typed create-moc payload. */
export interface MocSuggestion {
	readonly community: number;
	readonly members: readonly string[];
	readonly totalMembers: number;
	readonly suggestedTitle: string;
	readonly score: number;
	readonly suggestion: {
		kind: 'create-moc';
		payload: { community: number; title: string; members: readonly string[] };
	};
}

/** Everything one MOC pass reads: the graph, its facts, the partition and the ranking seam. */
export interface SuggestMocsInput {
	readonly graph: GraphView;
	readonly notes: ReadonlyMap<string, NoteFacts>;
	readonly communities: ReadonlyMap<string, number>;
	readonly lookup: RankingLookup;
	readonly constants?: AnalysisConstants;
}

/** RED stub: no suggestion is produced yet. */
export function suggestMocs(input: SuggestMocsInput): MocSuggestion[] {
	void input;
	return [];
}
