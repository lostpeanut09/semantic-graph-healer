import { describe, expect, it } from 'vitest';
import { DEFAULT_CONSTANTS } from '../../../src/core/detection/constants';
import { createDetectionContext } from '../../../src/core/detection/context';
import { missingReciprocals } from '../../../src/core/detection/detectors/missingReciprocals';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import { findingId } from '../../../src/core/detection/id';
import type { DetectionOptions, Finding } from '../../../src/core/detection/types';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { buildScenario, type DetectionScenario, type ScenarioName } from '../../fixtures/detectionScenarios';

/**
 * missingReciprocals.test.ts - DET-04: a hierarchy-keyed frontmatter link with no
 * reverse edge of any kind is reported once, with the inverse key as the repair.
 */

type HierarchyKey = 'up' | 'down' | 'parent' | 'child' | 'next' | 'prev';

/** An adapter-shaped edge with every field defaulted. */
function edge(source: string, target: string | null, extra: Partial<TypedEdge> = {}): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target === null ? 'missing' : target.replace(/\.md$/, ''),
		provenance: 'body',
		resolved: target !== null,
		...(target === null ? { unresolvedKind: 'doc' as const } : {}),
		...extra,
	};
}

/** A resolved frontmatter hierarchy edge. */
function hierarchy(source: string, target: string, key: HierarchyKey): TypedEdge {
	return edge(source, target, { provenance: 'frontmatter', provenanceKey: key });
}

/** Indexes edges into a fresh AnalysisState, registering every endpoint as a note. */
function stateWith(edges: readonly TypedEdge[]): AnalysisState {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const record of edges) {
		register(record.source);
		// Notes are markdown files; an attachment target stays a non-note on purpose.
		if (record.target !== null && record.target.endsWith('.md')) register(record.target);
		bySource.get(record.source)?.push(record);
	}
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return state;
}

/** The graph view over a raw edge list. */
function viewOf(edges: readonly TypedEdge[]): GraphView {
	return createGraphView(stateWith(edges));
}

/** Runs the reciprocal detector over a raw edge list. */
function detect(edges: readonly TypedEdge[], options: DetectionOptions = {}): readonly Finding[] {
	return missingReciprocals.detect(createDetectionContext({ graph: viewOf(edges), options, now: 1 }));
}

/** The mock-vault scenario as an indexed state: every fact path is upserted, edge-less ones included. */
function stateFromScenario(scenario: DetectionScenario): AnalysisState {
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...scenario.facts.keys()].map((path) => ({
			path,
			edges: [...(scenario.edges.get(path) ?? [])],
		})),
		deletes: [],
	});
	return state;
}

/** Runs the detector over one named mock-vault scenario. */
function detectScenario(name: ScenarioName): readonly Finding[] {
	return missingReciprocals.detect(
		createDetectionContext({ graph: createGraphView(stateFromScenario(buildScenario(name))), now: 1 }),
	);
}

describe('DET-04 missing reciprocal detector', () => {
	it('reports a one-way up link with the inverse-key repair', () => {
		const findings = detect([hierarchy('a.md', 'b.md', 'up')]);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.kind).toBe('missing-reciprocal');
		expect(finding?.id).toBe(findingId('missing-reciprocal', 'up', ['a.md', 'b.md']));
		expect(finding?.confidence).toBe(DEFAULT_CONSTANTS.confidences['missing-reciprocal']);
		expect(finding?.notes).toEqual(['a.md', 'b.md']);
		expect(finding?.explanation).toBe('Frontmatter up link from a.md to b.md has no reverse link.');
		expect(finding?.suggestion).toEqual({
			kind: 'add-reciprocal',
			payload: { from: 'b.md', to: 'a.md', key: 'down' },
		});
	});

	it('suggests the inverse key for all six hierarchy pairs', () => {
		const pairs: readonly (readonly [HierarchyKey, string])[] = [
			['up', 'down'],
			['down', 'up'],
			['parent', 'child'],
			['child', 'parent'],
			['next', 'prev'],
			['prev', 'next'],
		];
		for (const [key, inverse] of pairs) {
			const [finding] = detect([hierarchy('a.md', 'b.md', key)]);
			expect(finding?.suggestion.payload).toEqual({ from: 'b.md', to: 'a.md', key: inverse });
			expect(finding?.id).toBe(findingId('missing-reciprocal', key, ['a.md', 'b.md']));
		}
	});

	it('stays silent when a reverse edge exists under another key', () => {
		expect(detect([hierarchy('a.md', 'b.md', 'up'), hierarchy('b.md', 'a.md', 'next')])).toEqual([]);
	});

	it('stays silent when the reverse edge is a body link', () => {
		expect(detect([hierarchy('a.md', 'b.md', 'up'), edge('b.md', 'a.md')])).toEqual([]);
	});

	it('ignores body links and non-hierarchy frontmatter keys', () => {
		expect(
			detect([
				edge('a.md', 'b.md'),
				edge('a.md', 'c.md', { provenance: 'frontmatter', provenanceKey: 'related' }),
			]),
		).toEqual([]);
	});

	it('never derives a write from an integration edge', () => {
		expect(
			detect([
				edge('a.md', 'b.md', { provenance: 'integration', provenanceKey: 'up' }),
			]),
		).toEqual([]);
	});

	it('reports a duplicated hierarchy edge once', () => {
		expect(detect([hierarchy('a.md', 'b.md', 'up'), hierarchy('a.md', 'b.md', 'up')])).toHaveLength(1);
	});

	it('ignores unresolved, attachment and self targets', () => {
		expect(
			detect([
				edge('a.md', null, { provenance: 'frontmatter', provenanceKey: 'up' }),
				edge('a.md', 'image.png', { provenance: 'frontmatter', provenanceKey: 'up' }),
				hierarchy('a.md', 'a.md', 'up'),
			]),
		).toEqual([]);
	});

	it('sorts findings by source, target then key', () => {
		const findings = detect([
			hierarchy('b.md', 'd.md', 'up'),
			hierarchy('a.md', 'c.md', 'next'),
			hierarchy('a.md', 'b.md', 'up'),
			hierarchy('a.md', 'b.md', 'prev'),
		]);
		expect(
			findings.map((finding) => [finding.notes[0] ?? '', finding.notes[1] ?? '', finding.id]),
		).toEqual([
			['a.md', 'b.md', findingId('missing-reciprocal', 'prev', ['a.md', 'b.md'])],
			['a.md', 'b.md', findingId('missing-reciprocal', 'up', ['a.md', 'b.md'])],
			['a.md', 'c.md', findingId('missing-reciprocal', 'next', ['a.md', 'c.md'])],
			['b.md', 'd.md', findingId('missing-reciprocal', 'up', ['b.md', 'd.md'])],
		]);
	});

	it('produces the same finding ids regardless of insertion order', () => {
		const edges = [
			hierarchy('a.md', 'b.md', 'up'),
			hierarchy('b.md', 'c.md', 'next'),
			hierarchy('c.md', 'a.md', 'parent'),
		];
		const forward = detect(edges).map((finding) => finding.id);
		const backward = detect([...edges].reverse()).map((finding) => finding.id);
		expect(forward).toHaveLength(3);
		expect(backward).toEqual(forward);
	});

	it('looks each target out-set up once, not once per inbound edge', () => {
		const edges: TypedEdge[] = [];
		for (let i = 0; i < 20; i++) {
			edges.push(hierarchy(`src${String(i).padStart(2, '0')}.md`, 'hub.md', 'up'));
		}
		const view = viewOf(edges);
		const outCalls = new Map<string, number>();
		const counting: GraphView = {
			...view,
			out: (path) => {
				outCalls.set(path, (outCalls.get(path) ?? 0) + 1);
				return view.out(path);
			},
		};
		const context = createDetectionContext({ graph: counting, now: 1 });
		// Only the detector's own lookups: shared preparation traverses the view too.
		outCalls.clear();
		missingReciprocals.detect(context);
		expect(outCalls.get('hub.md')).toBe(1);
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario('reciprocal-missing').map((finding) => finding.kind)).toEqual([
			'missing-reciprocal',
		]);
		expect(detectScenario('reciprocal-present')).toEqual([]);
	});
});
