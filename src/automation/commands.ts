import { Notice } from 'obsidian';
import type { Command } from 'obsidian';
import type { AnalysisReport } from '../core/analysis/types';
import { toGraphError, type Result } from '../model/errors';
import type { OutputWriteResult } from './outputWrite';

/**
 * The full analysis pass as a command: runs the automation facade's
 * `runAnalysis()` over the real detection + analysis services, notifies a
 * sentence-case summary with note/edge counts on success, and bounds every
 * rejection into a typed failure Notice (never an unhandled rejection).
 */
export function buildRunAnalysisCommand(
	run: () => Promise<Result<AnalysisReport>>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-run-analysis',
		name: 'Run full analysis',
		callback: () => {
			void run().then(
				(result) => {
					if (result.ok) {
						notify(
							`Analysis: ${result.value.summary.notes} notes, ${result.value.summary.edges} edges`,
						);
						return;
					}
					const detail = result.error.kind === 'vault' ? `: ${result.error.message}` : '';
					notify(`Semantic Graph Healer: analysis failed (${result.error.kind})${detail}`);
				},
				(cause: unknown) => {
					const error = toGraphError(cause);
					const detail = error.kind === 'vault' ? `: ${error.message}` : '';
					notify(`Semantic Graph Healer: analysis failed (${error.kind})${detail}`);
				},
			);
		},
	};
}

/** RED stub - final signature only; the implementation lands in GREEN. */
export function buildExportAnalysisJsonCommand(
	_runAnalysis: () => Promise<Result<AnalysisReport>>,
	_writeJson: (path: string, payload: unknown) => Promise<OutputWriteResult>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-export-analysis-json',
		name: 'Export analysis report as JSON',
		callback: () => {
			notify('Export not implemented');
		},
	};
}
