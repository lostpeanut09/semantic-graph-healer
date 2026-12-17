import { Notice } from 'obsidian';
import type { Command } from 'obsidian';
import type { AnalysisReport } from '../core/analysis/types';
import { toGraphError, type Result } from '../model/errors';
import type { OutputWriteResult } from './outputWrite';

/** The fixed hidden-root destination for the exported analysis report. */
export const ANALYSIS_EXPORT_PATH = '.sgh/analysis.json';

/** Formats one typed failure line; only vault errors carry their message detail. */
function failureLine(
	label: string,
	error: { readonly kind: string; readonly message?: string },
): string {
	const detail = error.kind === 'vault' && error.message !== undefined ? `: ${error.message}` : '';
	return `Semantic Graph Healer: ${label} (${error.kind})${detail}`;
}

/**
 * The full analysis pass as a command: runs the automation facade's
 * `runAnalysis()` over the real detection + analysis services, notifies a
 * sentence-case summary with note/edge counts on success, and bounds every
 * rejection (including a synchronous throw) into a typed failure Notice - never
 * an unhandled rejection (T-12-08).
 */
export function buildRunAnalysisCommand(
	run: () => Promise<Result<AnalysisReport>>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-run-analysis',
		name: 'Run full analysis',
		callback: () => {
			void Promise.resolve()
				.then(() => run())
				.then(
					(result) => {
						if (result.ok) {
							notify(
								`Analysis: ${result.value.summary.notes} notes, ${result.value.summary.edges} edges`,
							);
							return;
						}
						notify(failureLine('analysis failed', result.error));
					},
					(cause: unknown) => {
						notify(failureLine('analysis failed', toGraphError(cause)));
					},
				);
		},
	};
}

/**
 * Exports the latest analysis report as pretty-printed JSON under the hidden
 * `.sgh/analysis.json` path through the injected writer only (the shared
 * `writeAutomationJson` sink). Every failure - analysis error, writer error,
 * thrown or rejected promise - becomes one typed sentence-case Notice and never
 * escapes the command dispatcher.
 */
export function buildExportAnalysisJsonCommand(
	runAnalysis: () => Promise<Result<AnalysisReport>>,
	writeJson: (path: string, payload: unknown) => Promise<OutputWriteResult>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-export-analysis-json',
		name: 'Export analysis report as JSON',
		callback: () => {
			void Promise.resolve()
				.then(async () => {
					const result = await runAnalysis();
					if (!result.ok) {
						notify(failureLine('export failed', result.error));
						return;
					}
					const written = await writeJson(ANALYSIS_EXPORT_PATH, result.value);
					if (!written.ok) {
						notify(failureLine('export failed', written.error));
						return;
					}
					notify(`Semantic Graph Healer: analysis exported to ${written.path}`);
				})
				.catch((cause: unknown) => {
					notify(failureLine('export failed', toGraphError(cause)));
				});
		},
	};
}
