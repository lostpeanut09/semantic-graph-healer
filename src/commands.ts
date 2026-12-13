import { Notice } from 'obsidian';
import type { Command } from 'obsidian';
import { withErrorBoundary } from './model/errors';
import type { CapabilityMatrix } from './services/capabilityMatrix';

/**
 * The diagnostics command is core and stays ungated (INT-02). It reports the optional-dependency
 * matrix as a Notice; the notifier is injectable so tests assert the text without the DOM, and
 * the callback is wrapped in an error boundary so a failure surfaces instead of vanishing (T-02-10).
 */
export function buildCommands(
	matrix: CapabilityMatrix,
	notify: (message: string) => void = (message) => new Notice(message),
): Command[] {
	return [
		{
			id: 'sgl-run-diagnostics',
			name: 'Run Semantic Graph Diagnostics',
			callback: () => {
				const result = withErrorBoundary(() => matrix.summary());
				if (result.ok) {
					notify(`Semantic Graph Healer: ${result.value}`);
					return;
				}
				const detail = result.error.kind === 'vault' ? `: ${result.error.message}` : '';
				notify(`Semantic Graph Healer: diagnostics failed (${result.error.kind})${detail}`);
			},
		},
	];
}

/** RED stub: the command exists, but it neither runs the pass nor notifies anyone yet. */
export function buildDetectionCommand(
	run: () => Promise<string>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	void run;
	void notify;
	return { id: 'sgh-detection', name: 'Detection', callback: () => undefined };
}
