import { describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import type { NoteFacts } from '../../../src/model/noteFacts';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { createDetectionContext } from '../../../src/core/detection/context';
import { isMoc, mocSaturation } from '../../../src/core/detection/detectors/mocSaturation';
import { createGraphView } from '../../../src/core/detection/graphView';
import type { DetectionOptions, Finding } from '../../../src/core/detection/types';
import { buildScenario, type DetectionScenario } from '../../fixtures/detectionScenarios';

/**
 * mocSaturation.test.ts - DET-07: the MOC predicate (name/tag/folder), the
 * unique-children threshold, duplicate collapsing and facts-only classification.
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

/** One note's facts with every field defaulted from its path. */
function facts(path: string, extra: Partial<NoteFacts> = {}): NoteFacts {
	const file = path.split('/').pop() ?? path;
	return {
		path,
		name: file.replace(/\.md$/, ''),
		folder: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
		tags: [],
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 0,
		...extra,
		headings: extra.headings ?? [],
	};
}

/** A MOC note with `children` unique outgoing links, plus optional extra edges per child. */
function mocState(
	children: number,
	{ duplicates = 1, moc = 'MOC.md' }: { duplicates?: number; moc?: string } = {},
): { state: AnalysisState; notes: Map<string, NoteFacts> } {
	const entries: (readonly [string, readonly TypedEdge[]])[] = [];
	const notes = new Map<string, NoteFacts>([[moc, facts(moc)]]);
	const outgoing: TypedEdge[] = [];
	for (let i = 0; i < children; i++) {
		const child = `child${String(i).padStart(2, '0')}.md`;
		for (let d = 0; d < duplicates; d++) outgoing.push(edge(moc, child));
		entries.push([child, []]);
		notes.set(child, facts(child));
	}
	entries.push([moc, outgoing]);
	return { state: stateWith(entries), notes };
}

/** Runs the MOC detector over a state and facts with optional detection options. */
function detectMoc(
	{ state, notes }: { state: AnalysisState; notes: Map<string, NoteFacts> },
	options: DetectionOptions = {},
): readonly Finding[] {
	return mocSaturation.detect(
		createDetectionContext({ graph: createGraphView(state), notes, options, now: 1 }),
	);
}

/** The mock-vault scenario as a state plus facts. */
function detectScenario(scenario: DetectionScenario): readonly Finding[] {
	const entries: (readonly [string, readonly TypedEdge[]])[] = [];
	for (const path of scenario.facts.keys()) entries.push([path, scenario.edges.get(path) ?? []]);
	const notes = new Map<string, NoteFacts>(scenario.facts);
	return mocSaturation.detect(
		createDetectionContext({ graph: createGraphView(stateWith(entries)), notes, now: 1 }),
	);
}

describe('DET-07 MOC predicate', () => {
	it('recognizes a MOC by name, tag or folder', () => {
		expect(isMoc(facts('notes/MOC - Projects.md'))).toBe(true);
		expect(isMoc(facts('notes/a.md', { tags: ['index/moc'] }))).toBe(true);
		expect(isMoc(facts('mocs/overview.md'))).toBe(true);
		expect(isMoc(facts('x/moc/deep.md'))).toBe(true);
	});

	it('rejects a non-MOC note', () => {
		expect(isMoc(facts('meetings/Meeting notes.md', { tags: ['project'] }))).toBe(false);
		expect(isMoc(facts('notes/a.md', { tags: ['index/map'] }))).toBe(false);
	});
});

describe('DET-07 moc saturation detector', () => {
	it('saturates a MOC above the unique-children threshold', () => {
		const findings = detectMoc(mocState(26));
		expect(findings).toHaveLength(1);
		expect(detectMoc(mocState(25))).toHaveLength(0);
	});

	it('carries the MOC path and the child count', () => {
		const [finding] = detectMoc(mocState(26));
		expect(finding?.notes).toEqual(['MOC.md']);
		expect(finding?.suggestion).toEqual({
			kind: 'split-moc',
			payload: { moc: 'MOC.md', childCount: 26 },
		});
	});

	it('counts duplicate edges once', () => {
		expect(detectMoc(mocState(25, { duplicates: 2 }))).toHaveLength(0);
		const [finding] = detectMoc(mocState(26, { duplicates: 2 }));
		expect(finding?.suggestion.payload).toEqual({ moc: 'MOC.md', childCount: 26 });
	});

	it('never classifies a note without facts as a MOC', () => {
		const { state } = mocState(26);
		expect(
			mocSaturation.detect(createDetectionContext({ graph: createGraphView(state), now: 1 })),
		).toEqual([]);
	});

	it('reads the threshold from the options', () => {
		expect(detectMoc(mocState(4))).toHaveLength(0);
		expect(detectMoc(mocState(4), { mocSaturationMaxChildren: 3 })).toHaveLength(1);
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario(buildScenario('moc-saturated')).map((finding) => finding.kind)).toEqual([
			'moc-saturation',
		]);
		expect(detectScenario(buildScenario('moc-unsaturated'))).toEqual([]);
	});

	it('produces the same finding ids regardless of insertion order', () => {
		const forward = mocState(26);
		const shuffledState = createAnalysisState();
		const entries: (readonly [string, readonly TypedEdge[]])[] = [];
		const outgoing: TypedEdge[] = [];
		for (let i = 25; i >= 0; i--) {
			const child = `child${String(i).padStart(2, '0')}.md`;
			outgoing.push(edge('MOC.md', child));
			entries.push([child, []]);
		}
		entries.push(['MOC.md', outgoing]);
		applyDelta(shuffledState, {
			upserts: entries.map(([path, edges]) => ({ path, edges: [...edges] })),
			deletes: [],
		});
		const a = detectMoc(forward).map((finding) => finding.id);
		const b = detectMoc({ state: shuffledState, notes: forward.notes }).map((finding) => finding.id);
		expect(a).toHaveLength(1);
		expect(a).toEqual(b);
	});
});
