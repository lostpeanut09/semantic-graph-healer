import { describe, expect, it } from 'vitest';
import {
	graphDeltaSchema,
	graphStatsSchema,
	parseWorkerRequest,
	parseWorkerResponse,
	WORKER_PROTOCOL_VERSION,
} from '../../src/workers/workerProtocol';
import type { TypedEdge } from '../../src/model/graph';

const edge: TypedEdge = {
	source: 'a.md',
	target: 'b.md',
	kind: 'explicit',
	confidence: 1,
	linktext: 'b',
	provenance: 'body',
	resolved: true,
};

const delta = { upserts: [{ path: 'a.md', edges: [edge] }], deletes: [] };

describe('worker protocol schemas', () => {
	it('exports a versioned protocol', () => {
		expect(WORKER_PROTOCOL_VERSION).toBe(1);
	});

	it('accepts a well-formed graph delta', () => {
		expect(graphDeltaSchema.safeParse(delta).success).toBe(true);
	});

	it('accepts well-formed graph stats', () => {
		expect(graphStatsSchema.safeParse({ nodes: 1, edges: 1, unresolved: 0 }).success).toBe(true);
	});
});

describe('parseWorkerRequest', () => {
	it('parses a valid ping request', () => {
		expect(parseWorkerRequest({ id: 7, kind: 'ping', payload: null })).toEqual({
			ok: true,
			value: { id: 7, kind: 'ping', payload: null },
		});
	});

	it('parses a valid stats request with an absent payload', () => {
		const result = parseWorkerRequest({ id: 8, kind: 'stats' });
		expect(result).toEqual({ ok: true, value: { id: 8, kind: 'stats', payload: null } });
	});

	it('parses a valid apply request carrying the validated delta', () => {
		const result = parseWorkerRequest({ id: 2, kind: 'apply', payload: delta });
		expect(result.ok).toBe(true);
		if (!result.ok || result.value.kind !== 'apply') {
			throw new Error('expected a parsed apply request');
		}
		expect(result.value.payload.upserts).toHaveLength(1);
		expect(result.value.payload.upserts[0]?.path).toBe('a.md');
	});

	it('rejects a non-number id', () => {
		const result = parseWorkerRequest({ id: '1', kind: 'ping', payload: null });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});

	it('rejects an unknown request kind', () => {
		const result = parseWorkerRequest({ id: 1, kind: 'explode', payload: null });
		expect(result.ok).toBe(false);
	});

	it('rejects a ping with a non-null payload', () => {
		const result = parseWorkerRequest({ id: 1, kind: 'ping', payload: { sneaky: true } });
		expect(result.ok).toBe(false);
	});

	it('rejects an apply payload whose edge confidence is out of bounds', () => {
		// T-04-05 firing negative control: confidence is bounded at the boundary.
		const result = parseWorkerRequest({
			id: 1,
			kind: 'apply',
			payload: { upserts: [{ path: 'a.md', edges: [{ ...edge, confidence: 2 }] }], deletes: [] },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});
});

describe('parseWorkerResponse', () => {
	it('parses an ok response carrying stats', () => {
		const stats = { nodes: 2, edges: 3, unresolved: 1 };
		expect(parseWorkerResponse({ id: 3, kind: 'ok', stats })).toEqual({
			ok: true,
			value: { id: 3, kind: 'ok', stats },
		});
	});

	it('rejects an ok response without stats', () => {
		const result = parseWorkerResponse({ id: 3, kind: 'ok' });
		expect(result.ok).toBe(false);
	});

	it('parses an error response carrying a message', () => {
		const result = parseWorkerResponse({
			id: 4,
			kind: 'error',
			error: { kind: 'vault', message: 'boom' },
		});
		expect(result).toEqual({
			ok: true,
			value: { id: 4, kind: 'error', error: { kind: 'vault', message: 'boom' } },
		});
	});

	it('rejects an error response without a message', () => {
		const result = parseWorkerResponse({ id: 4, kind: 'error', error: { kind: 'vault' } });
		expect(result.ok).toBe(false);
	});

	it('rejects a malformed envelope', () => {
		const result = parseWorkerResponse({ kind: 'ok', stats: { nodes: 0, edges: 0, unresolved: 0 } });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});
});
