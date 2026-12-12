import '@vitest/web-worker';
import { afterEach, describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../src/model/graph';

/**
 * Real-worker protocol round-trip through @vitest/web-worker (same-thread Worker
 * simulation). Blob URLs are not supported by the harness, so the worker is
 * addressed by file URL - the host-side Blob wiring is covered in workerHost.test.ts.
 */

const workerUrl = new URL('../../src/workers/analysis.worker.ts', import.meta.url);
let worker: Worker | null = null;

function startWorker(): Worker {
	worker = new Worker(workerUrl);
	return worker;
}

/** Posts a message and resolves with the first reply. */
function ask(target: Worker, message: unknown): Promise<unknown> {
	return new Promise((resolve) => {
		target.onmessage = (event: MessageEvent) => resolve(event.data);
		target.postMessage(message);
	});
}

const edge = (overrides: Partial<TypedEdge> = {}): TypedEdge => ({
	source: 'a.md',
	target: 'b.md',
	kind: 'explicit',
	confidence: 1,
	linktext: 'b',
	provenance: 'body',
	resolved: true,
	...overrides,
});

afterEach(() => {
	worker?.terminate();
	worker = null;
});

describe('analysis worker protocol', () => {
	it('answers a ping with the empty stats', async () => {
		const target = startWorker();
		await expect(ask(target, { id: 1, kind: 'ping', payload: null })).resolves.toEqual({
			id: 1,
			kind: 'ok',
			stats: { nodes: 0, edges: 0, unresolved: 0 },
		});
	});

	it('applies a delta counting every edge and the unresolved ones', async () => {
		const target = startWorker();
		const delta = {
			upserts: [
				{
					path: 'a.md',
					edges: [edge(), edge({ target: null, linktext: 'missing', resolved: false, unresolvedKind: 'doc' })],
				},
			],
			deletes: [],
		};
		// The plan prose said edges:1; the shipped analysis core counts every edge
		// (two here) and tracks null targets separately - pinned by analysisCore.test.ts.
		await expect(ask(target, { id: 1, kind: 'apply', payload: delta })).resolves.toEqual({
			id: 1,
			kind: 'ok',
			stats: { nodes: 1, edges: 2, unresolved: 1 },
		});
	});

	it('reads the same stats back', async () => {
		const target = startWorker();
		await ask(target, {
			id: 1,
			kind: 'apply',
			payload: { upserts: [{ path: 'a.md', edges: [edge(), edge({ target: null, resolved: false })] }], deletes: [] },
		});
		await expect(ask(target, { id: 2, kind: 'stats', payload: null })).resolves.toEqual({
			id: 2,
			kind: 'ok',
			stats: { nodes: 1, edges: 2, unresolved: 1 },
		});
	});

	it('drops a deleted note contribution', async () => {
		const target = startWorker();
		await ask(target, {
			id: 1,
			kind: 'apply',
			payload: { upserts: [{ path: 'a.md', edges: [edge()] }], deletes: [] },
		});
		await expect(
			ask(target, { id: 2, kind: 'apply', payload: { upserts: [], deletes: ['a.md'] } }),
		).resolves.toEqual({
			id: 2,
			kind: 'ok',
			stats: { nodes: 0, edges: 0, unresolved: 0 },
		});
	});

	it('answers an invalid apply payload with the worker error envelope', async () => {
		const target = startWorker();
		// The only path through errorEnvelope: handleRequest throws on a null payload,
		// onmessage catches it and posts the serialized envelope with the echoed id.
		await expect(ask(target, { id: 7, kind: 'apply', payload: null })).resolves.toEqual({
			id: 7,
			kind: 'error',
			error: { kind: 'vault', message: expect.stringMatching(/^sgh-analysis-worker: /) as unknown },
		});
	});

	it('answers an unknown request kind with the default-branch error', async () => {
		const target = startWorker();
		await expect(ask(target, { id: 8, kind: 'nope', payload: null })).resolves.toEqual({
			id: 8,
			kind: 'error',
			error: { kind: 'vault', message: 'Unknown worker request kind: nope' },
		});
	});
});
