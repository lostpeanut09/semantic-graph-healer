import { describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import type { NoteFacts } from '../../../src/model/noteFacts';
import { createDetectionContext } from '../../../src/core/detection/context';
import { tagPropagation } from '../../../src/core/detection/detectors/tagPropagation';
import { createGraphView } from '../../../src/core/detection/graphView';
import type { Finding } from '../../../src/core/detection/types';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';

/** One note's facts with merged tags (candidate generation reads these only). */
function facts(path: string, tags: readonly string[] = []): NoteFacts {
	return {
		path,
		name: path.replace(/\.md$/, ''),
		folder: '',
		tags: [...tags],
		headings: [],
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 0,
	};
}

/** A resolved hierarchy edge with the given provenance key. */
function hierarchyEdge(source: string, target: string, key: string): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target.replace(/\.md$/, ''),
		provenance: 'frontmatter',
		provenanceKey: key,
		resolved: true,
	};
}

interface Fixture {
	readonly state: AnalysisState;
	readonly notes: ReadonlyMap<string, NoteFacts>;
}

/** Parent P with hierarchy children C1..Cn carrying `up` edges to P; per-child tags configurable. */
function fixture(childTags: Readonly<Record<string, readonly string[]>> = {}): Fixture {
	const children = ['C1.md', 'C2.md', 'C3.md'];
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [
			{ path: 'P.md', edges: [] },
			...children.map((child) => ({
				path: child,
				edges: [hierarchyEdge(child, 'P.md', 'up')],
			})),
		],
		deletes: [],
	});
	const notes = new Map<string, NoteFacts>([
		['P.md', facts('P.md', ['chemistry'])],
		...children.map((child) => [child, facts(child, childTags[child] ?? [])] as const),
	]);
	return { state, notes };
}

function detect({ state, notes }: Fixture): readonly Finding[] {
	return tagPropagation.detect(
		createDetectionContext({ graph: createGraphView(state), notes, now: 1 }),
	);
}

describe('tag-propagation detector', () => {
	it('emits exactly one propagate-tags finding with the pinned payload and coverage confidence', () => {
		const findings = detect(
			fixture({ 'C1.md': ['chemistry'], 'C2.md': ['chemistry'] }),
		);
		expect(findings).toHaveLength(1);
		const finding = findings[0];
		expect(finding?.kind).toBe('tag-propagation');
		expect(finding?.confidence).toBeCloseTo(2 / 3);
		expect(finding?.notes).toEqual(['P.md', 'C3.md']);
		expect(finding?.suggestion).toEqual({
			kind: 'propagate-tags',
			payload: {
				parent: 'P.md',
				tag: 'chemistry',
				missingChildren: ['C3.md'],
				totalChildren: 3,
			},
		});
		expect(finding?.explanation).toContain('chemistry');
		expect(finding?.explanation).toContain('P.md');
	});

	it('counts a case-variant child tag as already carrying the parent tag', () => {
		const findings = detect(
			fixture({ 'C1.md': ['Chemistry'], 'C2.md': ['chemistry'] }),
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.notes).toEqual(['P.md', 'C3.md']);
	});

	it('never derives tag propagation from integration edges', () => {
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{ path: 'P.md', edges: [] },
				{
					path: 'C1.md',
					edges: [{ ...hierarchyEdge('C1.md', 'P.md', 'up'), provenance: 'integration' }],
				},
				{
					path: 'C2.md',
					edges: [{ ...hierarchyEdge('C2.md', 'P.md', 'up'), provenance: 'integration' }],
				},
			],
			deletes: [],
		});
		const notes = new Map<string, NoteFacts>([
			['P.md', facts('P.md', ['chemistry'])],
			['C1.md', facts('C1.md')],
			['C2.md', facts('C2.md')],
		]);
		expect(
			tagPropagation.detect(createDetectionContext({ graph: createGraphView(state), notes, now: 1 })),
		).toEqual([]);
	});

	it('emits nothing for a parent with fewer than 2 hierarchy children', () => {
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{ path: 'P.md', edges: [] },
				{ path: 'Only.md', edges: [hierarchyEdge('Only.md', 'P.md', 'up')] },
			],
			deletes: [],
		});
		const notes = new Map<string, NoteFacts>([
			['P.md', facts('P.md', ['chemistry'])],
			['Only.md', facts('Only.md')],
		]);
		expect(tagPropagation.detect(createDetectionContext({ graph: createGraphView(state), notes, now: 1 }))).toEqual(
			[],
		);
	});

	it('emits nothing when every child already carries the tag', () => {
		expect(
			detect(
				fixture({
					'C1.md': ['chemistry'],
					'C2.md': ['chemistry'],
					'C3.md': ['chemistry'],
				}),
			),
		).toEqual([]);
	});

	it('reads direction from the key: a down edge from the parent names the same child', () => {
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{
					path: 'P.md',
					edges: [
						hierarchyEdge('P.md', 'C1.md', 'down'),
						hierarchyEdge('P.md', 'C2.md', 'down'),
					],
				},
				{ path: 'C1.md', edges: [] },
				{ path: 'C2.md', edges: [] },
			],
			deletes: [],
		});
		const notes = new Map<string, NoteFacts>([
			['P.md', facts('P.md', ['chemistry'])],
			['C1.md', facts('C1.md', ['chemistry'])],
			['C2.md', facts('C2.md')],
		]);
		const findings = tagPropagation.detect(
			createDetectionContext({ graph: createGraphView(state), notes, now: 1 }),
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.suggestion.payload).toEqual({
			parent: 'P.md',
			tag: 'chemistry',
			missingChildren: ['C2.md'],
			totalChildren: 2,
		});
	});

	it('does not treat body edges or next/prev branching edges as parent-child', () => {
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{ path: 'P.md', edges: [] },
				{
					path: 'C1.md',
					edges: [
						{
							source: 'C1.md',
							target: 'P.md',
							kind: 'explicit',
							confidence: 1,
							linktext: 'P',
							provenance: 'body',
							resolved: true,
						},
					],
				},
				{ path: 'C2.md', edges: [hierarchyEdge('C2.md', 'P.md', 'next')] },
			],
			deletes: [],
		});
		const notes = new Map<string, NoteFacts>([
			['P.md', facts('P.md', ['chemistry'])],
			['C1.md', facts('C1.md')],
			['C2.md', facts('C2.md')],
		]);
		expect(
			tagPropagation.detect(createDetectionContext({ graph: createGraphView(state), notes, now: 1 })),
		).toEqual([]);
	});

	it('counts a nested child tag as carrying the parent tag', () => {
		const findings = detect(
			fixture({ 'C1.md': ['chemistry/organic'], 'C2.md': ['chemistry'] }),
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.suggestion.payload['missingChildren']).toEqual(['C3.md']);
	});
});
