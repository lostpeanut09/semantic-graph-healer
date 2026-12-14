/**
 * One analysis pass: project the graph once, choose the rank method from the
 * density guard, run the kernel and hand everything to the report assembler.
 */
import type { NoteFacts } from '../../model/noteFacts';
import type { GraphView } from '../detection/graphView';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import { assembleAnalysisReport } from './report';
import { resolveAnalysisOptions, type AnalysisOptions, type AnalysisReport } from './types';

/** Everything one analysis pass reads: the graph, its facts and the injected knobs. */
export interface AnalysisInput {
	readonly graph: GraphView;
	readonly notes: ReadonlyMap<string, NoteFacts>;
	readonly options?: AnalysisOptions;
	readonly constants?: AnalysisConstants;
	/** Explicit clock stamp; wins over `options.now` so a test pins every timestamp. */
	readonly now?: number;
}

/** RED stub: assembles an empty report without projecting the graph or ranking it. */
export function runAnalysis(input: AnalysisInput): AnalysisReport {
	const resolved = resolveAnalysisOptions(
		input.options,
		input.constants ?? DEFAULT_ANALYSIS_CONSTANTS,
	);
	return assembleAnalysisReport({
		graph: input.graph,
		communities: new Map(),
		rank: new Float64Array(0),
		authorities: [],
		method: 'power-iteration',
		now: input.now ?? resolved.now,
	});
}
