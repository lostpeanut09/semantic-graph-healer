import { describe, expect, it } from 'vitest';
import { buildUndirectedCsr } from '../../../src/core/analysis/csr';
import { projectUndirected } from '../../../src/core/analysis/projection';
import { mulberry32 } from '../../../src/core/analysis/random';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import type { IndexSnapshotFile } from '../../../src/core/index/vaultIndexService';
import type { TypedEdge } from '../../../src/model/graph';
import {
	applyDelta,
	createAnalysisState,
	type AnalysisState,
} from '../../../src/workers/analysisCore';
import { generateSyntheticVault } from '../../fixtures/syntheticVault';

/**
 * projection.test.ts - the one undirected note projection and the one seeded
 * PRNG: deduped sorted neighbours over out + in, a symmetric undirected CSR,
 * and the fixture stream pinned to its pre-move values.
 */

/** An adapter-shaped resolved note edge with every field defaulted. */
function edge(source: string, target: string): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target.replace(/\.md$/, ''),
		provenance: 'body',
		resolved: true,
	};
}

/** Indexes edges into a fresh AnalysisState, registering every endpoint plus the isolated notes. */
function stateOf(edges: readonly TypedEdge[], isolated: readonly string[] = []): AnalysisState {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const record of edges) {
		register(record.source);
		if (record.target !== null) register(record.target);
		bySource.get(record.source)?.push(record);
	}
	for (const path of isolated) register(path);
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return state;
}

/** The note-only view over the indexed edges. */
function viewOf(edges: readonly TypedEdge[], isolated: readonly string[] = []): GraphView {
	return createGraphView(stateOf(edges, isolated));
}

/** The pre-move fixture PRNG, frozen as the reference stream the move must preserve. */
function referenceMulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The pre-move fixture generator, frozen: the import swap must not change a byte of it. */
function referenceVault(
	noteCount: number,
	seed: number,
): { files: IndexSnapshotFile[]; edges: Map<string, TypedEdge[]> } {
	const random = referenceMulberry32(seed);
	const pathFor = (position: number): string => `notes/${position}.md`;
	const files: IndexSnapshotFile[] = [];
	const edges = new Map<string, TypedEdge[]>();
	for (let position = 0; position < noteCount; position += 1) {
		const source = pathFor(position);
		files.push({ path: source, mtime: position, size: 1 });
		const targets = [
			(position + 1) % noteCount,
			Math.floor(random() * noteCount),
			Math.floor(random() * noteCount),
		];
		edges.set(
			source,
			targets.map((target) => ({
				source,
				target: pathFor(target),
				kind: 'explicit',
				confidence: 1,
				linktext: `notes/${target}`,
				provenance: 'body',
				resolved: true,
			})),
		);
	}
	return { files, edges };
}

describe('projectUndirected', () => {
	it('dedupes and sorts the undirected projection with each edge counted once', () => {
		const projection = projectUndirected(
			viewOf([edge('a.md', 'b.md'), edge('b.md', 'a.md'), edge('a.md', 'c.md')]),
		);
		expect(projection.edgeCount).toBe(2);
		expect(projection.adjacency.get('a.md')).toEqual(['b.md', 'c.md']);
		expect(projection.adjacency.get('b.md')).toEqual(['a.md']);
		expect(projection.adjacency.get('c.md')).toEqual(['a.md']);
	});

	it('keeps the degree sum at exactly twice the edge count', () => {
		const projection = projectUndirected(
			viewOf([edge('a.md', 'b.md'), edge('b.md', 'a.md'), edge('a.md', 'c.md')]),
		);
		let degreeSum = 0;
		for (const degree of projection.degree.values()) degreeSum += degree;
		expect(degreeSum).toBe(2 * projection.edgeCount);
	});
});

describe('buildUndirectedCsr', () => {
	it('is symmetric in both directions with offsets of length n + 1', () => {
		const csr = buildUndirectedCsr(viewOf([edge('a.md', 'b.md'), edge('b.md', 'c.md')]));
		expect(csr.offsets.length).toBe(csr.paths.length + 1);
		expect(csr.offsets[csr.offsets.length - 1]).toBe(csr.targets.length);
		for (let v = 0; v < csr.paths.length; v++) {
			for (let e = csr.offsets[v]!; e < csr.offsets[v + 1]!; e++) {
				const w = csr.targets[e]!;
				const back = Array.from(csr.targets.subarray(csr.offsets[w]!, csr.offsets[w + 1]!));
				expect(back).toContain(v);
			}
		}
	});
});

describe('mulberry32', () => {
	it('keeps the seeded stream the fixture produced before the move', () => {
		const random = mulberry32(42);
		expect(random()).toBe(0.6011037519201636);
		expect(random()).toBe(0.44829055899754167);
		expect(random()).toBe(0.8524657934904099);
		expect(random()).toBe(0.6697340414393693);
		expect(random()).toBe(0.17481389874592423);
	});
});

describe('generateSyntheticVault', () => {
	it('still produces the pre-move vault for the same seed', () => {
		expect(generateSyntheticVault(1000, 42)).toStrictEqual(referenceVault(1000, 42));
	});
});
