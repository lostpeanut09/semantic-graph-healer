/**
 * Minimal plain report fixtures for the automation facade and URI tests.
 * Every object is structured-clone-safe plain data, matching the report
 * contracts the real services return.
 */
import type { AnalysisReport } from '../../src/core/analysis/types';
import type { DetectionReport, Finding } from '../../src/core/detection/types';

let findingSequence = 0;

/** One plain finding with deterministic overrides. */
export function makeFinding(overrides: Partial<Finding> = {}): Finding {
	findingSequence += 1;
	return {
		id: `finding-${findingSequence}`,
		kind: 'orphan',
		confidence: 0.5,
		notes: ['notes/A.md'],
		explanation: 'Note has no incoming links',
		suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
		...overrides,
	};
}

/** One plain detection report, shaped like `findingsToJson`'s input. */
export function makeDetectionReport(overrides: Partial<DetectionReport> = {}): DetectionReport {
	return {
		findings: [],
		health: {
			connectivity: 0.85,
			linkIntegrity: 0.9,
			structure: 0.75,
			freshness: 0.6,
			densityBand: 'dense',
		},
		metrics: [],
		summary: {
			notes: 42,
			edges: 137,
			unresolved: 3,
			maxInDegree: 5,
			maxOutDegree: 4,
			communityCount: 2,
			density: 0.079,
			densityBand: 'dense',
		},
		canvas: { canvases: 0, parsed: 0, skipped: [], danglingEdges: 0, findings: [] },
		generatedAt: 1700000000000,
		graph: { nodes: 42, edges: 137, unresolved: 3 },
		factCoverage: { notesWithFacts: 40, totalNotes: 42 },
		detectorErrors: [],
		...overrides,
	};
}

/** One plain analysis report with the same field set the worker returns. */
export function makeAnalysisReport(overrides: Partial<AnalysisReport> = {}): AnalysisReport {
	return {
		summary: {
			notes: 42,
			edges: 137,
			density: 0.079,
			densityBand: 'dense',
			authorityCount: 1,
			pageRankMethod: 'power-iteration',
			betweennessMethod: 'exact',
			clusteringGlobal: 0.5,
			generatedAt: 1700000000000,
		},
		authorities: [{ path: 'notes/A.md', score: 1, rank: 1 }],
		metrics: [],
		centrality: [],
		clustering: [],
		cocitation: [],
		similarities: [],
		predictions: [],
		mocSuggestions: [],
		truncated: {},
		...overrides,
	};
}
