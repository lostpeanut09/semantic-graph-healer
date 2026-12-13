import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	EMPTY_CANVAS_FILE,
	canvasDegrees,
	detectCanvasBlackHoles,
	type CanvasFileInput,
	type JsonCanvas,
} from '../../../src/core/detection/canvas';

/**
 * canvas.test.ts - DET-17 pure canvas counter: degree maps over node ids,
 * dangling edge endpoints ignored (Pitfall 14), and one black-hole finding per
 * node with outgoing and no incoming edges (CONTEXT: "outgoing but no incoming").
 */

/** Reads one JSON Canvas fixture and normalizes it like the adapter schema: both arrays default to []. */
function fixture(name: string): JsonCanvas {
	const raw = JSON.parse(readFileSync(`tests/fixtures/canvas/${name}.canvas`, 'utf8')) as Partial<JsonCanvas>;
	return { nodes: raw.nodes ?? [], edges: raw.edges ?? [] };
}

/** One canvas input for the pure counter. */
function input(path: string, canvas: JsonCanvas): CanvasFileInput {
	return { path, canvas };
}

describe('canvasDegrees', () => {
	it('counts one outgoing and one incoming degree for a single edge', () => {
		const canvas: JsonCanvas = {
			nodes: [
				{ id: 'n1', type: 'text' },
				{ id: 'n2', type: 'file', file: 'notes/beta.md' },
			],
			edges: [{ id: 'e1', fromNode: 'n1', toNode: 'n2' }],
		};

		const degrees = canvasDegrees(canvas);

		expect([...degrees.out]).toEqual([['n1', 1]]);
		expect([...degrees.in]).toEqual([['n2', 1]]);
		expect(degrees.danglingEdges).toBe(0);
	});

	it('returns empty maps for an empty canvas', () => {
		const degrees = canvasDegrees(EMPTY_CANVAS_FILE);

		expect(degrees.out.size).toBe(0);
		expect(degrees.in.size).toBe(0);
		expect(degrees.danglingEdges).toBe(0);
	});

	it('counts an edge with an unknown endpoint as dangling and never as a degree', () => {
		const degrees = canvasDegrees(fixture('dangling'));

		expect(degrees.out.size).toBe(0);
		expect(degrees.in.size).toBe(0);
		expect(degrees.danglingEdges).toBe(1);
	});
});

describe('detectCanvasBlackHoles', () => {
	it('flags the source of one edge and not its target', () => {
		const canvas: JsonCanvas = {
			nodes: [
				{ id: 'n1', type: 'text' },
				{ id: 'n2', type: 'text' },
			],
			edges: [{ id: 'e1', fromNode: 'n1', toNode: 'n2' }],
		};

		const { findings } = detectCanvasBlackHoles([input('boards/one.canvas', canvas)]);

		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			kind: 'canvas-black-hole',
			confidence: 0.8,
			notes: ['boards/one.canvas'],
		});
		expect(findings[0]?.suggestion).toEqual({
			kind: 'add-canvas-edge',
			payload: { canvas: 'boards/one.canvas', node: 'n1' },
		});
	});

	it('explains both degree counts for a node with outgoing and no incoming edges', () => {
		const { findings } = detectCanvasBlackHoles([input('boards/blackhole.canvas', fixture('blackhole'))]);

		expect(findings).toHaveLength(1);
		expect(findings[0]?.explanation).toContain('2 outgoing');
		expect(findings[0]?.explanation).toContain('0 incoming');
	});

	it('reports an empty canvas as parsed with no findings', () => {
		const result = detectCanvasBlackHoles([input('boards/empty.canvas', fixture('empty'))]);

		expect(result.findings).toEqual([]);
		expect(result.danglingEdges).toBe(0);
		expect(result.parsed).toBe(1);
	});

	it('accumulates dangling edges across canvases', () => {
		const result = detectCanvasBlackHoles([
			input('boards/a.canvas', fixture('dangling')),
			input('boards/b.canvas', fixture('dangling')),
		]);

		expect(result.danglingEdges).toBe(2);
		expect(result.findings).toEqual([]);
	});

	it('sorts findings by canvas path then node id', () => {
		const canvas: JsonCanvas = {
			nodes: [
				{ id: 'z', type: 'text' },
				{ id: 'a', type: 'text' },
				{ id: 'sink', type: 'text' },
			],
			edges: [
				{ id: 'e1', fromNode: 'z', toNode: 'sink' },
				{ id: 'e2', fromNode: 'a', toNode: 'sink' },
			],
		};

		const { findings } = detectCanvasBlackHoles([
			input('boards/z.canvas', fixture('blackhole')),
			input('boards/a.canvas', canvas),
		]);

		expect(findings.map((finding) => finding.notes[0])).toEqual([
			'boards/a.canvas',
			'boards/a.canvas',
			'boards/z.canvas',
		]);
		expect(findings.map((finding) => finding.suggestion.payload['node'])).toEqual(['a', 'z', 'n1']);
	});

	it('produces the same finding ids regardless of edge order', () => {
		const blackhole = fixture('blackhole');
		const shuffled: JsonCanvas = { nodes: blackhole.nodes, edges: [...blackhole.edges].reverse() };

		const original = detectCanvasBlackHoles([input('boards/blackhole.canvas', blackhole)]);
		const reversed = detectCanvasBlackHoles([input('boards/blackhole.canvas', shuffled)]);

		expect(reversed.findings.map((finding) => finding.id)).toEqual(
			original.findings.map((finding) => finding.id),
		);
	});
});
