import { Command } from 'obsidian';
import type { CapabilityMatrix } from './services/capabilityMatrix';

/**
 * The diagnostics command is core and stays ungated (INT-02). The matrix is threaded through so
 * the first capability-gated command (Phases 5/12) can consume it without another wiring change;
 * until then it is referenced explicitly rather than silently dropped.
 */
export function buildCommands(matrix: CapabilityMatrix): Command[] {
	void matrix;
	return [
		{
			id: 'sgl-run-diagnostics',
			name: 'Run Semantic Graph Diagnostics',
			callback: () => {},
		},
	];
}
