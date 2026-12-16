import { describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { createDetectionContext, type DetectionContextInput } from '../../../src/core/detection/context';
import { orphans } from '../../../src/core/detection/detectors/orphans';
import { createGraphView } from '../../../src/core/detection/graphView';
import { compareCodeUnits } from '../../../src/core/detection/id';
import { runDetection } from '../../../src/core/detection/registry';
import { canonicalFindings, diffReports, EMPTY_CANVAS } from '../../../src/core/detection/report';
import type { DetectionContext, Detector, Finding } from '../../../src/core/detection/types';

/**
 * report.test.ts - the canonical report contract: determinism across insertion
 * orders, (kind, id) ordering with id dedupe, per-detector isolation, and the
 * id-based diff.
 */

/** An adapter-shaped edge with every field defaulted. */
function edge(source: string, target: string | null, extra: Partial<TypedEdge> = {}): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target ?? 'missing',
		provenance: 'body',
		resolved: target !== null,
		...(target === null ? { unresolvedKind: 'doc' as const } : {}),
		...extra,
	};
}

/** Indexes entries into a fresh AnalysisState; an empty edge list still registers the note. */
function stateWith(entries: readonly (readonly [string, readonly TypedEdge[]])[]): AnalysisState {
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: entries.map(([path, edges]) => ({ path, edges: [...edges] })),
		deletes: [],
	});
	return state;
}

/** A context over the state, with a fixed clock unless the caller overrides it. */
function contextFor(
	state: AnalysisState,
	input: Partial<DetectionContextInput> = {},
): DetectionContext {
	return createDetectionContext({ graph: createGraphView(state), now: 1, ...input });
}

/** A minimal finding for canonicalization tests. */
function finding(id: string, kind: Finding['kind']): Finding {
	return {
		id,
		kind,
		confidence: 1,
		notes: [],
		explanation: '',
		suggestion: { kind: 'reconnect-orphan', payload: {} },
	};
}

describe('canonical report', () => {
	it('produces deep-equal reports for the same logical graph in different insertion orders', () => {
		const entriesA: (readonly [string, readonly TypedEdge[]])[] = [
			['a.md', [edge('a.md', 'c.md'), edge('a.md', 'b.md')]],
			['b.md', [edge('b.md', 'c.md')]],
			['c.md', []],
			['lonely.md', []],
		];
		const entriesB: (readonly [string, readonly TypedEdge[]])[] = [
			['lonely.md', []],
			['c.md', []],
			['b.md', [edge('b.md', 'c.md')]],
			['a.md', [edge('a.md', 'b.md'), edge('a.md', 'c.md')]],
		];
		const first = runDetection(contextFor(stateWith(entriesA)));
		const second = runDetection(contextFor(stateWith(entriesB)));
		expect(first.findings).toStrictEqual(second.findings);
		expect(first.health).toStrictEqual(second.health);
		expect(first.metrics).toStrictEqual(second.metrics);
		expect(first.summary).toStrictEqual(second.summary);
	});

	it('collapses duplicate findings with the same id to one', () => {
		const duplicate = finding('dup', 'orphan');
		expect(canonicalFindings([duplicate, duplicate])).toHaveLength(1);
	});

	it('orders findings by kind then id', () => {
		const result = canonicalFindings([
			finding('b', 'orphan'),
			finding('a', 'orphan'),
			finding('z', 'broken-link'),
		]);
		expect(result.map((entry) => `${entry.kind}:${entry.id}`)).toEqual([
			'broken-link:z',
			'orphan:a',
			'orphan:b',
		]);
	});

	it('stamps the report with the context counters', () => {
		const context = contextFor(stateWith([['lonely.md', []]]), { now: 42 });
		const report = runDetection(context);
		expect(report.generatedAt).toBe(42);
		expect(report.graph).toStrictEqual(context.graph.stats);
		expect(report.factCoverage).toEqual({ notesWithFacts: 0, totalNotes: 1 });
		expect(report.health.densityBand).toBe('sparse');
		expect(report.canvas).toBe(EMPTY_CANVAS);
	});

	it('counts only facts for indexed notes (WR-03)', () => {
		const factsFor = (path: string) => ({
			path,
			name: path.replace(/\.md$/, ''),
			folder: '',
			tags: [],
			headings: [],
			frontmatter: { multiValueKeys: [], scalars: {} },
			mtime: 1,
		});
		const context = contextFor(stateWith([['a.md', []]]), {
			notes: new Map([
				['a.md', factsFor('a.md')],
				// A leftover facts entry for a path the graph no longer has must not count.
				['ghost.md', factsFor('ghost.md')],
			]),
		});
		expect(runDetection(context).factCoverage).toEqual({ notesWithFacts: 1, totalNotes: 1 });
	});

	it('isolates a throwing detector and still reports the surviving findings', () => {
		const throwing: Detector = {
			id: 'cycle',
			detect() {
				throw new Error('boom');
			},
		};
		const report = runDetection(contextFor(stateWith([['lonely.md', []]])), [throwing, orphans]);
		expect(report.detectorErrors).toEqual([{ detector: 'cycle', message: 'boom' }]);
		expect(report.findings.map((entry) => entry.kind)).toEqual(['orphan']);
	});
});

describe('diffReports', () => {
	it('puts every finding in added when there is no previous report', () => {
		const next = runDetection(contextFor(stateWith([['lonely.md', []]])));
		const diff = diffReports(null, next);
		expect(diff.added).toStrictEqual(next.findings);
		expect(diff.removed).toEqual([]);
		expect(diff.unchanged).toEqual([]);
	});

	it('diffs by id: untouched findings stay unchanged, the changed note moves', () => {
		// Pinned to the orphan detector: this test specifies diffReports, so it must not
		// depend on which detectors the full registry currently contains.
		const before = runDetection(
			contextFor(
				stateWith([
					['a.md', []],
					['b.md', []],
					['c.md', [edge('c.md', 'd.md')]],
					['d.md', []],
				]),
			),
			[orphans],
		);
		const after = runDetection(
			contextFor(
				stateWith([
					['a.md', [edge('a.md', 'c.md')]],
					['b.md', []],
					['c.md', [edge('c.md', 'd.md')]],
					['d.md', []],
				]),
			),
			[orphans],
		);
		const diff = diffReports(before, after);
		expect(diff.added).toEqual([]);
		expect(diff.removed.map((entry) => entry.notes[0])).toEqual(['a.md']);
		expect(diff.unchanged.map((entry) => entry.notes[0])).toEqual(['b.md']);
	});
});

describe('compareCodeUnits', () => {
	it('orders paths by code unit, not locale', () => {
		const paths = ['notes/A.md', 'notes/Z.md', 'notes/a.md', 'notes/b.md', 'notes/ä.md'];
		expect([...paths].sort(compareCodeUnits)).toEqual([
			'notes/A.md',
			'notes/Z.md',
			'notes/a.md',
			'notes/b.md',
			'notes/ä.md',
		]);
	});
});
