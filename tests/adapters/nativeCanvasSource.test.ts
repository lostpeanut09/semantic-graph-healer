import { describe, expect, it, vi } from 'vitest';
import { NativeCanvasSource } from '../../src/adapters/nativeCanvasSource';
import { createConfiguredApp } from '../conftest';

/**
 * nativeCanvasSource.test.ts - the main-thread canvas boundary: every .canvas
 * read once through cachedRead, malformed JSON skipped instead of thrown, the
 * byte cap enforced before reading, and files named by canvas nodes never
 * opened.
 */

const CANVAS_FILES: Record<string, string> = {
	'boards/valid.canvas': JSON.stringify({
		nodes: [
			{ id: 'n1', type: 'text', text: 'Alpha' },
			{ id: 'n2', type: 'file', file: 'notes/plain.md' },
		],
		edges: [{ id: 'e1', fromNode: 'n1', toNode: 'n2' }],
	}),
	'boards/empty.canvas': '{}',
	'boards/malformed.canvas': '{"nodes": [',
	// One invalid node poisons the array: the document is skipped, not emptied (WR-06).
	'boards/bad-nodes.canvas': JSON.stringify({
		nodes: [{ id: 'ok', type: 'text' }, { type: 'text' }],
		edges: [{ id: 'e1', fromNode: 'ok', toNode: 'ok' }],
	}),
	'notes/plain.md': '# x',
};

describe('NativeCanvasSource', () => {
	it('reads every canvas once through cachedRead and never opens a referenced file', async () => {
		const app = createConfiguredApp(CANVAS_FILES);
		const cachedRead = vi.spyOn(app.vault, 'cachedRead');

		const result = await new NativeCanvasSource(app).readAll();

		expect(result.canvases.map((entry) => entry.path)).toEqual([
			'boards/empty.canvas',
			'boards/valid.canvas',
		]);
		expect(result.skipped).toEqual([
			{ path: 'boards/bad-nodes.canvas', reason: 'malformed' },
			{ path: 'boards/malformed.canvas', reason: 'malformed' },
		]);
		// An empty document parses to the two defaulted arrays.
		expect(result.canvases.find((entry) => entry.path === 'boards/empty.canvas')?.canvas).toEqual({
			nodes: [],
			edges: [],
		});
		const readPaths = cachedRead.mock.calls.map(([file]) => file.path);
		expect(readPaths).toEqual([
			'boards/bad-nodes.canvas',
			'boards/empty.canvas',
			'boards/malformed.canvas',
			'boards/valid.canvas',
		]);
		expect(readPaths).not.toContain('notes/plain.md');
		cachedRead.mockRestore();
	});

	it('skips every canvas over the byte cap without reading it', async () => {
		const app = createConfiguredApp(CANVAS_FILES);
		const cachedRead = vi.spyOn(app.vault, 'cachedRead');

		const result = await new NativeCanvasSource(app, 1).readAll();

		expect(result.canvases).toEqual([]);
		expect(result.skipped).toEqual([
			{ path: 'boards/bad-nodes.canvas', reason: 'too-large' },
			{ path: 'boards/empty.canvas', reason: 'too-large' },
			{ path: 'boards/malformed.canvas', reason: 'too-large' },
			{ path: 'boards/valid.canvas', reason: 'too-large' },
		]);
		expect(cachedRead).not.toHaveBeenCalled();
		cachedRead.mockRestore();
	});
});
