import { afterEach, describe, expect, it, vi } from 'vitest';
import { CircuitBreaker } from '../../src/integrations/breaker';
import {
	BREADCRUMBS_LIMITS,
	canonicalBreadcrumbsLabel,
	createBreadcrumbsAdapter,
	mapBreadcrumbsEdges,
	readBreadcrumbsFieldGroups,
	snapshotBreadcrumbs,
} from '../../src/integrations/breadcrumbs';
import type { BreadcrumbsSnapshotEdge } from '../../src/integrations/ports';
import { BREADCRUMBS_REVISION_MISMATCH, createBreadcrumbsFake } from './fakes';

/**
 * The Breadcrumbs 4.x snapshot/mapping core against the structural fake:
 * EdgeStruct accessors are snapped synchronously (the revision trap maps to a
 * typed error, never a throw), canonical direction labels resolve through
 * field_groups, and explicit round-0 edges stay distinct from bounded
 * inferred ones. Structural fakes only - no real ecosystem plugin runs.
 */

const record = (
	overrides: Partial<BreadcrumbsSnapshotEdge> = {},
): BreadcrumbsSnapshotEdge => ({
	edgeType: 'up',
	sourcePath: 'notes/alpha.md',
	targetPath: 'notes/beta.md',
	explicit: true,
	round: 0,
	...overrides,
});

describe('Breadcrumbs label mapping', () => {
	it('accepts every canonical direction label and normalizes case and whitespace', () => {
		for (const label of ['up', 'down', 'next', 'prev', 'same', 'parent', 'child']) {
			expect(canonicalBreadcrumbsLabel(label)).toBe(label);
		}
		expect(canonicalBreadcrumbsLabel('  UP ')).toBe('up');
		expect(canonicalBreadcrumbsLabel('Down')).toBe('down');
	});

	it('resolves a custom label through its field-group label (plural or canonical)', () => {
		const groups = [
			{ label: 'ups', fields: ['parent-of', 'ancestor'] },
			{ label: 'Sequence', fields: ['after'] },
			{ label: 'next', fields: ['following'] },
		];
		expect(canonicalBreadcrumbsLabel('parent-of', groups)).toBe('up');
		expect(canonicalBreadcrumbsLabel('ancestor', groups)).toBe('up');
		expect(canonicalBreadcrumbsLabel('following', groups)).toBe('next');
		// A non-canonical group label leaves the raw label inert.
		expect(canonicalBreadcrumbsLabel('after', groups)).toBeNull();
		expect(canonicalBreadcrumbsLabel('unknown', groups)).toBeNull();
	});

	it('reads field groups off the BCAPI through guarded gets only', () => {
		const fake = createBreadcrumbsFake({
			fieldGroups: [
				{ label: 'downs', fields: ['custom-down', 42 as unknown as string, ''] },
				{ label: '', fields: ['ignored'] },
				{ label: 'ups', fields: [] },
			],
		});
		expect(readBreadcrumbsFieldGroups(fake.plugin)).toEqual([
			{ label: 'downs', fields: ['custom-down'] },
		]);

		const hostile = {
			api: {
				field_groups: new Proxy([], {
					get: (): never => {
						throw new Error('hostile');
					},
				}),
			},
		};
		expect(readBreadcrumbsFieldGroups(hostile)).toEqual([]);
	});
});

describe('Breadcrumbs edge mapping', () => {
	it('maps canonical and field-group labels to canonical provenance keys, raw labels inert', () => {
		const edges = mapBreadcrumbsEdges(
			[
				record({ edgeType: 'up' }),
				record({ edgeType: 'Parent', targetPath: 'notes/parent.md' }),
				record({ edgeType: 'custom', targetPath: 'notes/custom.md' }),
				record({ edgeType: 'sibling', targetPath: 'notes/sibling.md' }),
			],
			{ fieldGroups: [{ label: 'downs', fields: ['custom'] }] },
		);
		expect(edges).toHaveLength(4);
		expect(edges.map((edge) => edge.provenanceKey)).toEqual(['up', 'parent', 'down', 'sibling']);
		for (const edge of edges) expect(edge.provenance).toBe('integration');
	});

	it('distinguishes explicit round-0 edges from bounded inferred ones', () => {
		const edges = mapBreadcrumbsEdges([
			record({ targetPath: 'notes/explicit.md', explicit: true, round: 0 }),
			record({ targetPath: 'notes/implied.md', explicit: false, round: 0 }),
			record({ targetPath: 'notes/round2.md', explicit: true, round: 2 }),
			record({ targetPath: 'notes/round10.md', explicit: false, round: 10 }),
		]);
		const byTarget = new Map(edges.map((edge) => [edge.target, edge]));
		expect(byTarget.get('notes/explicit.md')).toMatchObject({ kind: 'explicit', confidence: 1 });
		expect(byTarget.get('notes/implied.md')).toMatchObject({ kind: 'inferred', confidence: 0.8 });
		expect(byTarget.get('notes/round2.md')).toMatchObject({ kind: 'inferred', confidence: 0.7 });
		expect(byTarget.get('notes/round10.md')).toMatchObject({ kind: 'inferred', confidence: 0.6 });
		for (const edge of edges) {
			if (edge.kind === 'inferred') {
				expect(edge.confidence).toBeGreaterThanOrEqual(0.6);
				expect(edge.confidence).toBeLessThanOrEqual(0.8);
			}
		}
	});

	it('drops self loops and empty source/target entries and dedupes deterministically', () => {
		const edges = mapBreadcrumbsEdges([
			record({ sourcePath: 'notes/a.md', targetPath: 'notes/a.md' }),
			record({ sourcePath: '', targetPath: 'notes/b.md' }),
			record({ sourcePath: 'notes/a.md', targetPath: '' }),
			record({ sourcePath: 'notes/a.md', targetPath: 'notes/b.md', explicit: false, round: 0 }),
			record({ sourcePath: 'notes/a.md', targetPath: 'notes/b.md', explicit: false, round: 3 }),
			record({ sourcePath: 'notes/a.md', targetPath: 'notes/b.md', explicit: true, round: 0 }),
		]);
		expect(edges).toHaveLength(2);
		expect(edges[0]).toMatchObject({ kind: 'inferred', confidence: 0.8 });
		expect(edges[1]).toMatchObject({ kind: 'explicit', confidence: 1 });
	});
});

describe('Breadcrumbs snapshot', () => {
	it('snapshots EdgeStruct fields synchronously so a microtask graph rebuild cannot stale them', async () => {
		const fake = createBreadcrumbsFake({
			edges: [
				{ edgeType: 'up', sourcePath: 'notes/a.md', targetPath: 'notes/b.md' },
				{ edgeType: 'next', sourcePath: 'notes/a.md', targetPath: 'notes/c.md', explicit: false, round: 1 },
			],
		});
		const pending = snapshotBreadcrumbs({ api: fake.api, graph: fake.graph, path: 'notes/a.md' });
		queueMicrotask(() => fake.graph.bumpRevision());
		const result = await pending;

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toEqual([
			{ edgeType: 'up', sourcePath: 'notes/a.md', targetPath: 'notes/b.md', explicit: true, round: 0 },
			{
				edgeType: 'next',
				sourcePath: 'notes/a.md',
				targetPath: 'notes/c.md',
				explicit: false,
				round: 1,
			},
		]);
	});

	it('maps a revision-mismatch accessor throw to typed unavailable and never throws', async () => {
		const fake = createBreadcrumbsFake({
			edges: [{ edgeType: 'up', sourcePath: 'notes/a.md', targetPath: 'notes/b.md' }],
		});
		const pending = snapshotBreadcrumbs({ api: fake.api, graph: fake.graph, path: 'notes/a.md' });
		fake.graph.bumpRevision();

		const result = await pending;
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe('unavailable');
			expect(result.error.adapter).toBe('breadcrumbs');
		}
	});

	it('returns ok([]) for a path with no outgoing edges', async () => {
		const fake = createBreadcrumbsFake();
		const result = await snapshotBreadcrumbs({ api: fake.api, graph: fake.graph, path: 'notes/none.md' });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value).toEqual([]);
	});

	it('caps a huge edge list at the per-path limit and sorts deterministically', async () => {
		const fake = createBreadcrumbsFake();
		const seeds = Array.from({ length: BREADCRUMBS_LIMITS.edgesPerPath + 200 }, (_, index) => ({
			edgeType: index % 2 === 0 ? 'up' : 'down',
			sourcePath: 'notes/a.md',
			targetPath: `notes/target-${String(index).padStart(5, '0')}.md`,
			explicit: true,
			round: 0,
		}));
		fake.graph.seedEdges(seeds);

		const result = await snapshotBreadcrumbs({ api: fake.api, graph: fake.graph, path: 'notes/a.md' });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toHaveLength(BREADCRUMBS_LIMITS.edgesPerPath);
		const compare = (left: string, right: string): number =>
			left < right ? -1 : left > right ? 1 : 0;
		const sortKey = (edge: BreadcrumbsSnapshotEdge): string =>
			`${edge.sourcePath}\u0000${edge.targetPath}\u0000${edge.edgeType}\u0000${String(edge.round).padStart(6, '0')}`;
		const sorted = [...result.value].sort(
			(left, right) =>
				compare(sortKey(left), sortKey(right)) || left.round - right.round,
		);
		expect(result.value).toEqual(sorted);
	});

	it('maps malformed EdgeLists and structs to typed errors without throwing', async () => {
		const struct = (overrides: Record<string, unknown> = {}) => ({
			edge_type: 'up',
			source_path: () => 'notes/a.md',
			target_path: () => 'notes/b.md',
			explicit: () => true,
			round: () => 0,
			...overrides,
		});
		const cases: unknown[] = [
			{ get_neighbours: () => 42 },
			{ get_neighbours: () => null },
			{ get_neighbours: () => [{}] },
			{ get_neighbours: () => ({ get_edges: () => 'not an array' }) },
			{ get_neighbours: () => ({ get_edges: () => [null] }) },
			{ get_neighbours: () => ({ to_array: () => [struct({ source_path: () => 42 })] }) },
			{ get_neighbours: () => ({ get_edges: () => [struct({ target_path: () => undefined })] }) },
			{ get_neighbours: () => ({ get_edges: () => [struct({ round: () => Number.NaN })] }) },
			{ get_neighbours: () => ({ get_edges: () => [struct({ round: () => -1 })] }) },
			{ get_neighbours: () => ({ get_edges: () => [struct({ explicit: () => 'yes' })] }) },
			{ get_neighbours: () => ({}) },
			{
				get_neighbours: () => {
					throw new Error('sync get_neighbours boom');
				},
			},
		];
		for (const api of cases) {
			const result = await snapshotBreadcrumbs({ api, graph: {}, path: 'notes/a.md' });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(['parse', 'unavailable']).toContain(result.error.kind);
		}
	});

	it('rejects a non-string path with a typed parse error before touching the surface', async () => {
		let calls = 0;
		const api = {
			get_neighbours: () => {
				calls += 1;
				return undefined;
			},
		};
		const result = await snapshotBreadcrumbs({ api, graph: {}, path: 42 as never });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('parse');
		expect(calls).toBe(0);
	});
});

afterEach(() => {
	vi.useRealTimers();
});

const makeBreaker = (retryBudget = 0): CircuitBreaker =>
	new CircuitBreaker('breadcrumbs', { now: () => 0, constants: { retryBudget } });

describe('Breadcrumbs adapter', () => {
	it('exposes its name, readiness probe and deterministic integration edges from a valid 4.x fake', async () => {
		const fake = createBreadcrumbsFake({
			edges: [
				{ edgeType: 'up', sourcePath: 'notes/a.md', targetPath: 'notes/b.md' },
				{ edgeType: 'next', sourcePath: 'notes/a.md', targetPath: 'notes/c.md', explicit: false, round: 1 },
			],
		});
		const adapter = createBreadcrumbsAdapter({ plugin: fake.plugin, breaker: makeBreaker() });

		expect(adapter.name).toBe('breadcrumbs');
		expect(adapter.isAvailable()).toBe(true);
		const result = await adapter.edgesForPath('notes/a.md');

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.map((edge) => edge.provenanceKey)).toEqual(['up', 'next']);
		expect(result.value.map((edge) => edge.kind)).toEqual(['explicit', 'inferred']);
		expect(result.value.every((edge) => edge.provenance === 'integration')).toBe(true);
		expect(fake.api.calls).toEqual(['notes/a.md']);
	});

	it('reports unavailable for absent or invalid BCAPI surfaces', async () => {
		const absent = createBreadcrumbsAdapter({ plugin: {}, breaker: makeBreaker() });
		expect(absent.isAvailable()).toBe(false);
		const result = await absent.edgesForPath('notes/a.md');
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('unavailable');

		const invalid = createBreadcrumbsAdapter({
			plugin: { api: {} },
			breaker: makeBreaker(),
		});
		expect(invalid.isAvailable()).toBe(false);
		const invalidResult = await invalid.edgesForPath('notes/a.md');
		expect(invalidResult.ok).toBe(false);
		if (!invalidResult.ok) expect(['unavailable', 'parse']).toContain(invalidResult.error.kind);
	});

	it('maps throwing get_neighbours, stale accessors, rejections and garbage to typed errors', async () => {
		const plugins: unknown[] = [
			{
				api: {
					get_neighbours: () => {
						throw new Error('sync boom');
					},
				},
			},
			{
				api: { get_neighbours: () => Promise.reject(new Error('async boom')) },
			},
			{
				api: {
					get_neighbours: () => ({
						get_edges: () => [
							{
								edge_type: 'up',
								source_path: () => {
									throw new Error(BREADCRUMBS_REVISION_MISMATCH);
								},
							},
						],
					}),
				},
				graph: {},
			},
			{ api: { get_neighbours: () => ({ get_edges: () => 'garbage' }) } },
			{ api: { get_neighbours: () => [{ not: 'an EdgeList' }] } },
		];
		for (const plugin of plugins) {
			const adapter = createBreadcrumbsAdapter({ plugin, breaker: makeBreaker() });
			const result = await adapter.edgesForPath('notes/a.md');
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(['unavailable', 'parse']).toContain(result.error.kind);
				expect(result.error.adapter).toBe('breadcrumbs');
			}
		}
	});

	it('times out a never-resolving get_neighbours at the call timeout and clears every timer', async () => {
		vi.useFakeTimers();
		const baseline = vi.getTimerCount();
		const breaker = makeBreaker();
		const adapter = createBreadcrumbsAdapter({
			plugin: { api: { get_neighbours: () => new Promise(() => undefined) } },
			breaker,
		});

		const pending = adapter.edgesForPath('notes/a.md');
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(breaker.constants.callTimeoutMs - 1);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		const result = await pending;
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('timeout');
		expect(vi.getTimerCount()).toBe(baseline);
	});

	it('opens after two failed calls, returns circuit_open with zero further calls, then recovers', async () => {
		let now = 0;
		let calls = 0;
		let failing = true;
		const plugin = {
			api: {
				get_neighbours: () => {
					calls += 1;
					if (failing) throw new Error('boom');
					return undefined;
				},
			},
		};
		const breaker = new CircuitBreaker('breadcrumbs', {
			now: () => now,
			constants: { retryBudget: 0 },
		});
		const adapter = createBreadcrumbsAdapter({ plugin, breaker });

		for (let attempt = 0; attempt < 2; attempt += 1) {
			const result = await adapter.edgesForPath('notes/a.md');
			expect(result.ok).toBe(false);
		}
		expect(breaker.state).toBe('open');
		const callsBefore = calls;
		const blocked = await adapter.edgesForPath('notes/a.md');
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) expect(blocked.error.kind).toBe('circuit_open');
		expect(calls).toBe(callsBefore);

		failing = false;
		now = breaker.constants.cooldownMs;
		const recovered = await adapter.edgesForPath('notes/a.md');
		expect(recovered.ok).toBe(true);
		expect(breaker.state).toBe('closed');
	});
});
