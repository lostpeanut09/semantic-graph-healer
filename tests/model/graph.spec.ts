import { describe, it, expect } from 'vitest';
import { type EdgeKind, type TypedEdge, mergeEdges } from '../../src/model/graph';

const edgeAt = (
	source: string,
	target: string | null,
	confidence: number,
	linktext = target ?? '[[missing]]',
	kind: EdgeKind = 'explicit',
): TypedEdge => ({
	source,
	target,
	kind,
	confidence,
	linktext,
	provenance: 'body',
	resolved: target !== null,
	unresolvedKind: target === null ? 'doc' : undefined,
});

describe('mergeEdges', () => {
	it('mergeEdges keeps the higher-confidence edge', () => {
		const winner = edgeAt('a.md', 'b.md', 0.9);
		winner.provenance = 'frontmatter';
		winner.provenanceKey = 'up';
		const result = mergeEdges([winner], [edgeAt('a.md', 'b.md', 0.4)]);
		expect(result).toHaveLength(1);
		expect(result[0]?.confidence).toBe(0.9);
		// The winning edge keeps its provenance unchanged (no merge path strips it).
		expect(result[0]).toMatchObject({ provenance: 'frontmatter', provenanceKey: 'up' });
	});

	it('mergeEdges keeps the existing edge when confidence ties', () => {
		const existing = edgeAt('a.md', 'b.md', 0.9);
		existing.provenance = 'frontmatter';
		existing.provenanceKey = 'up';
		const result = mergeEdges([edgeAt('a.md', 'b.md', 0.4)], [existing]);
		expect(result).toHaveLength(1);
		expect(result[0]?.confidence).toBe(0.9);
		expect(result[0]).toMatchObject({ provenance: 'frontmatter', provenanceKey: 'up' });
	});

	it('mergeEdges collapses unresolved edges that share one linktext', () => {
		const result = mergeEdges(
			[edgeAt('a.md', null, 0.6, '[[foo]]')],
			[edgeAt('a.md', null, 0.4, '[[foo]]')],
		);
		expect(result).toHaveLength(1);
		expect(result[0]?.confidence).toBe(0.6);
		expect(result[0]?.linktext).toBe('[[foo]]');
	});

	it('mergeEdges keeps distinct linktexts as two edges', () => {
		const result = mergeEdges([
			edgeAt('a.md', null, 0.5, '[[foo]]'),
			edgeAt('a.md', null, 0.5, '[[folder/foo]]'),
			edgeAt('a.md', null, 0.5, '[[foo.md]]'),
		], []);
		expect(result).toHaveLength(3);
	});

	it('mergeEdges preserves first-seen insertion order', () => {
		const result = mergeEdges(
			[edgeAt('a.md', 'c.md', 0.5), edgeAt('a.md', 'b.md', 0.9)],
			[edgeAt('a.md', 'b.md', 0.4), edgeAt('a.md', 'a.md', 0.5)],
		);
		expect(result.map((edge) => edge.target)).toEqual(['b.md', 'a.md', 'c.md']);
	});

	it('mergeEdges keeps integration edges that differ only by direction label', () => {
		const integration = (key: string): TypedEdge => ({
			...edgeAt('a.md', 'b.md', 0.8),
			kind: 'inferred',
			provenance: 'integration',
			provenanceKey: key,
		});
		const result = mergeEdges([integration('up'), integration('down')], []);
		expect(result).toHaveLength(2);
		expect(result.map((edge) => edge.provenanceKey)).toEqual(['up', 'down']);
	});

	it('mergeEdges returns the other side unchanged when one side is empty', () => {
		const existing = [edgeAt('a.md', 'b.md', 0.5)];
		const incoming = [edgeAt('c.md', 'd.md', 0.5)];
		expect(mergeEdges([], existing)).toEqual(existing);
		expect(mergeEdges(incoming, [])).toEqual(incoming);
	});
});
