import { Notice } from 'obsidian';
import type { Command } from 'obsidian';
import type { CapabilityMatrix } from './services/capabilityMatrix';

/**
 * The diagnostics command is core and stays ungated (INT-02). It reports the optional-dependency
 * matrix as a Notice; the notifier is injectable so tests assert the text without the DOM.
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
				notify(`Semantic Graph Healer: ${matrix.summary()}`);
			},
		},
	];
}
