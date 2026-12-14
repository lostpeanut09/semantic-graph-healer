import { Notice } from 'obsidian';
import type { Command } from 'obsidian';
import { toGraphError, withErrorBoundary } from './model/errors';
import type { CapabilityMatrix } from './services/capabilityMatrix';
import type { ConfirmationToken, RepairSummary } from './ui/repairConfirmationModal';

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

/**
 * The repair command: resolves the reviewed suggestion, opens the confirmation
 * modal, and only then applies the plan with the token the modal produced. The
 * notifier is injectable so tests assert the text without the DOM, and the whole
 * flow is a bounded promise: a rejection notifies a failure line instead of
 * escaping as an unhandled rejection (T-07-18).
 */
export function buildRepairCommand(
	review: () => Promise<{
		summary: RepairSummary;
		apply: (token: ConfirmationToken) => Promise<string>;
	} | null>,
	openModal: (summary: RepairSummary) => Promise<ConfirmationToken | null>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-repair-suggestion',
		name: 'Repair suggestion for the active note',
		callback: () => {
			void review()
				.then(async (reviewed) => {
					if (reviewed === null) {
						notify('Run detection first');
						return;
					}
					const token = await openModal(reviewed.summary);
					if (token === null) return;
					notify(await reviewed.apply(token));
				})
				.catch((cause: unknown) => {
					const error = toGraphError(cause);
					const detail = error.kind === 'vault' ? `: ${error.message}` : '';
					notify(`Semantic Graph Healer: repair failed (${error.kind})${detail}`);
				});
		},
	};
}

/**
 * The full detection pass as a command. The notifier is injectable so tests assert the
 * text without the DOM, and the async run is bounded: a rejection notifies a failure line
 * instead of escaping as an unhandled rejection into Obsidian's dispatcher (T-05-19).
 */
export function buildDetectionCommand(
	run: () => Promise<string>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-run-detection',
		name: 'Run detection (full pass)',
		callback: () => {
			void run().then(
				(message) => notify(message),
				(cause: unknown) => {
					const error = toGraphError(cause);
					const detail = error.kind === 'vault' ? `: ${error.message}` : '';
					notify(`Semantic Graph Healer: detection failed (${error.kind})${detail}`);
				},
			);
		},
	};
}
