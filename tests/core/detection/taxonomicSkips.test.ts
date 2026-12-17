import { describe, expect, it } from 'vitest';
import { DEFAULT_CONSTANTS } from '../../../src/core/detection/constants';
import { createDetectionContext } from '../../../src/core/detection/context';
import { levelOf, taxonomicSkips } from '../../../src/core/detection/detectors/taxonomicSkips';
import { createGraphView } from '../../../src/core/detection/graphView';
import { findingId } from '../../../src/core/detection/id';
import type { Finding } from '../../../src/core/detection/types';
import type { TypedEdge } from '../../../src/model/graph';
import type { NoteFacts } from '../../../src/model/noteFacts';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { buildScenario, type ScenarioName } from '../../fixtures/detectionScenarios';

/**
 * taxonomicSkips.test.ts - DET-08: folder-level jumps over up/down/parent/child
 * hierarchy edges, the exported level model, missing-facts suppression and the
 * next/prev exclusion.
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

/** Indexes every edge endpoint (fact or not) into a fresh AnalysisState. */
function stateWith(edges: readonly TypedEdge[]): AnalysisState {
	const bySource = new Map<string, TypedEdge[]>();
	for (const record of edges) {
		const bucket = bySource.get(record.source) ?? [];
		bucket.push(record);
		bySource.set(record.source, bucket);
		if (record.target !== null && !bySource.has(record.target)) bySource.set(record.target, []);
	}
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return state;
}

/** Runs the detector with an explicit facts map over the edge endpoints. */
function detect(edges: readonly TypedEdge[], noteFacts: readonly NoteFacts[]): readonly Finding[] {
	return taxonomicSkips.detect(
		createDetectionContext({
			graph: createGraphView(stateWith(edges)),
			notes: new Map(noteFacts.map((entry) => [entry.path, entry])),
			now: 1,
		}),
	);
}

/** Runs the detector over one named mock-vault scenario. */
function detectScenario(name: ScenarioName): readonly Finding[] {
	const scenario = buildScenario(name);
	const state = stateWith([...scenario.edges.values()].flat());
	return taxonomicSkips.detect(
		createDetectionContext({
			graph: createGraphView(state),
			notes: new Map<string, NoteFacts>(scenario.facts),
			now: 1,
		}),
	);
}

describe('DET-08 level model', () => {
	it('counts folder depth with the vault root at zero', () => {
		expect(levelOf(facts('root.md'))).toBe(0);
		expect(levelOf(facts('projects/y.md'))).toBe(1);
		expect(levelOf(facts('areas/sub/deep/x.md'))).toBe(3);
	});
});

describe('DET-08 taxonomic skip detector', () => {
	it('reports a two-level jump with the expected middle level', () => {
		const findings = detect(
			[hierarchy('areas/sub/deep/x.md', 'projects/y.md', 'up')],
			[facts('areas/sub/deep/x.md'), facts('projects/y.md')],
		);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.kind).toBe('taxonomic-skip');
		expect(finding?.id).toBe(
			findingId('taxonomic-skip', 'up', ['areas/sub/deep/x.md', 'projects/y.md']),
		);
		expect(finding?.confidence).toBe(DEFAULT_CONSTANTS.confidences['taxonomic-skip']);
		expect(finding?.notes).toEqual(['areas/sub/deep/x.md', 'projects/y.md']);
		expect(finding?.suggestion).toEqual({
			kind: 'add-middle-link',
			payload: { from: 'areas/sub/deep/x.md', to: 'projects/y.md', expectedLevel: 2 },
		});
	});

	it('never derives a repair from an integration edge', () => {
		const integration = edge('areas/sub/deep/x.md', 'projects/y.md', {
			provenance: 'integration',
			provenanceKey: 'up',
		});
		expect(
			detect([integration], [facts('areas/sub/deep/x.md'), facts('projects/y.md')]),
		).toEqual([]);
	});

	it('never reports an adjacent or same-level hierarchy link', () => {
		// level 1 -> level 2: adjacent (delta 1).
		expect(
			detect(
				[hierarchy('areas/x.md', 'projects/sub/y.md', 'up')],
				[facts('areas/x.md'), facts('projects/sub/y.md')],
			),
		).toEqual([]);
		// level 2 -> level 2: same level (delta 0).
		expect(
			detect(
				[hierarchy('areas/sub/x.md', 'topics/map/y.md', 'parent')],
				[facts('areas/sub/x.md'), facts('topics/map/y.md')],
			),
		).toEqual([]);
	});

	it('ignores next and prev edges across folders', () => {
		// level 1 -> level 3 under a sibling key: would be a jump if it were a hierarchy.
		expect(
			detect([hierarchy('a/x.md', 'b/c/d/y.md', 'next')], [facts('a/x.md'), facts('b/c/d/y.md')]),
		).toEqual([]);
		expect(
			detect([hierarchy('b/c/d/y.md', 'a/x.md', 'prev')], [facts('a/x.md'), facts('b/c/d/y.md')]),
		).toEqual([]);
	});

	it('reports a downward jump symmetrically', () => {
		const [finding] = detect(
			[hierarchy('projects/y.md', 'areas/sub/deep/x.md', 'down')],
			[facts('projects/y.md'), facts('areas/sub/deep/x.md')],
		);
		expect(finding?.suggestion.payload).toEqual({
			from: 'projects/y.md',
			to: 'areas/sub/deep/x.md',
			expectedLevel: 2,
		});
	});

	it('suppresses the edge when either endpoint lacks facts', () => {
		const edges = [hierarchy('areas/sub/deep/x.md', 'projects/y.md', 'up')];
		expect(detect(edges, [facts('areas/sub/deep/x.md')])).toEqual([]);
		expect(detect(edges, [facts('projects/y.md')])).toEqual([]);
	});

	it('dedupes repeated edges and keeps one finding', () => {
		const edges = [
			hierarchy('areas/sub/deep/x.md', 'projects/y.md', 'up'),
			hierarchy('areas/sub/deep/x.md', 'projects/y.md', 'up'),
		];
		expect(detect(edges, [facts('areas/sub/deep/x.md'), facts('projects/y.md')])).toHaveLength(1);
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario('taxonomic-skip').map((finding) => finding.kind)).toEqual([
			'taxonomic-skip',
		]);
		expect(detectScenario('taxonomic-adjacent')).toEqual([]);
	});
});
