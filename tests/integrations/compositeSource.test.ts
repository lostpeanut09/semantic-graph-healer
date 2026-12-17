import { describe, expect, it } from 'vitest';
import { err, ok, type Result } from '../../src/model/errors';
import type { TypedEdge } from '../../src/model/graph';
import type { NoteFacts } from '../../src/model/noteFacts';
import type { DirtySet, IMetadataSource } from '../../src/ports/metadataSource';
import type { BreakerState, BreakerStateListener, BreakerTransition } from '../../src/integrations/breaker';
import {
	COMPOSITE_MAX_PATHS,
	createCompositeMetadataSource,
	type CompositeAdapterPort,
	type CompositeBreaker,
	type CompositeMetadataSource,
} from '../../src/integrations/compositeSource';
import type { IntegrationError, IntegrationResult } from '../../src/integrations/ports';

/**
 * Contract tests for the composite metadata source: native delegation, the
 * refresh-on-cache-miss-only loop contract, native-preferred merging, breaker
 * invalidation with late-resolution discard, bounded caches and disposal.
 */

const PATH = 'notes/alpha.md';
const OTHER = 'notes/beta.md';
const THIRD = 'notes/gamma.md';

function edge(overrides: Partial<TypedEdge> = {}): TypedEdge {
	return {
		source: PATH,
		target: 'notes/target.md',
		kind: 'explicit',
		confidence: 1,
		linktext: 'target',
		provenance: 'frontmatter',
		provenanceKey: 'up',
		resolved: true,
		...overrides,
	};
}

function factsFor(path: string): NoteFacts {
	return {
		path,
		name: path.replace(/\.md$/, ''),
		folder: '',
		tags: [],
		headings: [],
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 0,
	};
}

/** Minimal native port fake: records every delegation and stays controllable. */
class FakeNativeSource implements IMetadataSource {
	readonly edgeReads: string[] = [];
	readonly factReads: string[] = [];
	drains = 0;
	readonly failingPaths = new Set<string>();
	private readonly dirty = new Set<string>(['notes/dirty.md']);

	constructor(readonly edgesByPath: Record<string, TypedEdge[]> = {}) {}

	markDirty(path: string): void {
		this.dirty.add(path);
	}

	edgesForPath(path: string): Result<TypedEdge[]> {
		this.edgeReads.push(path);
		if (this.failingPaths.has(path)) return err({ kind: 'parse', path, issues: ['native boom'] });
		return ok(this.edgesByPath[path] ?? []);
	}

	factsForPath(path: string): Result<NoteFacts> {
		this.factReads.push(path);
		return ok(factsFor(path));
	}

	get dirtyPaths(): DirtySet {
		return this.dirty;
	}

	drainDirtyPaths(): string[] {
		this.drains += 1;
		const paths = [...this.dirty];
		this.dirty.clear();
		return paths;
	}
}

type AdapterHandler = (path: string) => Promise<IntegrationResult<readonly TypedEdge[]>>;

/** Adapter fake: counts calls and lets each test decide how the read settles. */
class FakeCompositeAdapter implements CompositeAdapterPort {
	readonly calls: string[] = [];
	available = true;

	constructor(private readonly handler: AdapterHandler = () => Promise.resolve({ ok: true, value: [] })) {}

	isAvailable(): boolean {
		return this.available;
	}

	edgesForPath(path: string): Promise<IntegrationResult<readonly TypedEdge[]>> {
		this.calls.push(path);
		return this.handler(path);
	}
}

/** Breaker fake: a manual state machine with the real listener contract. */
class FakeBreaker implements CompositeBreaker {
	private current: BreakerState = 'closed';
	private readonly listeners = new Set<BreakerStateListener>();

	get state(): BreakerState {
		return this.current;
	}

	get listenerCount(): number {
		return this.listeners.size;
	}

	subscribe(listener: BreakerStateListener): () => void {
		this.listeners.add(listener);
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			this.listeners.delete(listener);
		};
	}

	transition(to: BreakerState): void {
		const from = this.current;
		if (from === to) return;
		this.current = to;
		const change: BreakerTransition = { adapter: 'breadcrumbs', from, to, at: 0 };
		for (const listener of [...this.listeners]) listener(change);
	}
}

interface Harness {
	readonly native: FakeNativeSource;
	readonly adapter: FakeCompositeAdapter;
	readonly breaker: FakeBreaker;
	readonly invalidations: string[][];
	readonly composite: CompositeMetadataSource;
}

function harness(options: {
	edgesByPath?: Record<string, TypedEdge[]>;
	adapter?: FakeCompositeAdapter;
	maxPaths?: number;
	onInvalidate?: (paths: readonly string[]) => void;
} = {}): Harness {
	const native = new FakeNativeSource(options.edgesByPath ?? {});
	const adapter = options.adapter ?? new FakeCompositeAdapter();
	const breaker = new FakeBreaker();
	const invalidations: string[][] = [];
	const composite = createCompositeMetadataSource({
		native,
		adapter,
		breaker,
		onInvalidate: (paths) => {
			invalidations.push([...paths]);
			options.onInvalidate?.(paths);
		},
		...(options.maxPaths === undefined ? {} : { maxPaths: options.maxPaths }),
	});
	return { native, adapter, breaker, invalidations, composite };
}

/** Flushes the microtask queue so a settled refresh has run its continuation. */
async function flush(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

/** A successful adapter refresh result in the integration envelope. */
function success(edges: readonly TypedEdge[]): IntegrationResult<readonly TypedEdge[]> {
	return { ok: true, value: edges };
}

/** A failed adapter refresh result in the integration envelope. */
function failure(error: IntegrationError): IntegrationResult<readonly TypedEdge[]> {
	return { ok: false, error };
}

describe('CompositeMetadataSource', () => {
	describe('native delegation', () => {
		it('delegates factsForPath, dirtyPaths and drainDirtyPaths unchanged', () => {
			const { composite, native } = harness();
			expect(composite.factsForPath(PATH)).toEqual(ok(factsFor(PATH)));
			expect(native.factReads).toEqual([PATH]);
			expect([...composite.dirtyPaths]).toEqual(['notes/dirty.md']);
			expect(composite.drainDirtyPaths()).toEqual(['notes/dirty.md']);
			expect(composite.drainDirtyPaths()).toEqual([]);
			expect(native.drains).toBe(2);
		});

		it('returns a native edge error untouched and schedules no adapter read', () => {
			const { composite, native, adapter } = harness();
			native.failingPaths.add(PATH);
			const result = composite.edgesForPath(PATH);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.kind).toBe('parse');
			expect(adapter.calls).toEqual([]);
		});
	});

	describe('refresh on cache miss only', () => {
		it('returns native edges immediately and starts exactly one refresh on the first read', () => {
			const nativeEdge = edge();
			const { composite, adapter } = harness({ edgesByPath: { [PATH]: [nativeEdge] } });
			const result = composite.edgesForPath(PATH);
			expect(result).toEqual(ok([nativeEdge]));
			expect(adapter.calls).toEqual([PATH]);
			// A second read while the refresh is in flight neither duplicates it nor waits.
			expect(composite.edgesForPath(PATH)).toEqual(ok([nativeEdge]));
			expect(adapter.calls).toEqual([PATH]);
		});

		it('does not schedule a refresh when the adapter reports unavailable', () => {
			const { composite, adapter, native } = harness();
			adapter.available = false;
			composite.edgesForPath(PATH);
			expect(adapter.calls).toEqual([]);
			expect(native.edgeReads).toEqual([PATH]);
		});

		it('returns native-only edges with zero adapter calls while the breaker is open', () => {
			const nativeEdge = edge();
			const { composite, adapter, breaker } = harness({ edgesByPath: { [PATH]: [nativeEdge] } });
			breaker.transition('open');
			expect(composite.edgesForPath(PATH)).toEqual(ok([nativeEdge]));
			expect(adapter.calls).toEqual([]);
		});

		it('evicts a cached path that became dirty so a changed note refreshes its adapter edges', async () => {
			const { composite, adapter, native } = harness({
				adapter: new FakeCompositeAdapter(() =>
					Promise.resolve(success([edge({ provenance: 'integration' })])),
				),
			});
			composite.edgesForPath(PATH);
			await composite.whenIdle();
			expect(adapter.calls).toEqual([PATH]);

			native.markDirty(PATH);
			composite.edgesForPath(PATH);
			await composite.whenIdle();
			expect(adapter.calls).toEqual([PATH, PATH]);
		});

		it('drops cached adapter edges for every path drained as dirty before the index pass reads them', async () => {
			const { composite, adapter, native } = harness({
				adapter: new FakeCompositeAdapter(() =>
					Promise.resolve(success([edge({ provenance: 'integration' })])),
				),
			});
			composite.edgesForPath(PATH);
			await composite.whenIdle();
			native.markDirty(PATH);
			expect(composite.drainDirtyPaths()).toContain(PATH);

			composite.edgesForPath(PATH);
			await composite.whenIdle();
			expect(adapter.calls).toEqual([PATH, PATH]);
		});
	});

	describe('invalidation loop contract', () => {
		it('invalidates once after a successful refresh, then cache hits make zero calls and emit no second invalidation', async () => {
			const nativeEdge = edge({ target: 'notes/shared.md' });
			const adapterDuplicate = edge({
				target: 'notes/shared.md',
				provenance: 'integration',
				provenanceKey: undefined,
			});
			const adapterInferred = edge({
				target: 'notes/inferred.md',
				kind: 'inferred',
				confidence: 0.8,
				provenance: 'integration',
				provenanceKey: undefined,
			});
			const { composite, adapter, invalidations } = harness({
				edgesByPath: { [PATH]: [nativeEdge] },
				adapter: new FakeCompositeAdapter(() =>
					Promise.resolve(success([adapterDuplicate, adapterInferred])),
				),
			});
			composite.edgesForPath(PATH);
			await composite.whenIdle();
			expect(invalidations).toEqual([[PATH]]);
			expect(adapter.calls).toEqual([PATH]);

			// An index re-read after onInvalidate must hit the cache: no refresh, no second invalidate.
			for (let read = 0; read < 5; read += 1) {
				const merged = composite.edgesForPath(PATH);
				expect(merged.ok).toBe(true);
				if (merged.ok) {
					// Native confidence is 1.0 too, so the strict tie keeps the native edge...
					expect(merged.value).toContainEqual(nativeEdge);
					expect(merged.value).not.toContainEqual(adapterDuplicate);
					// ...while the inferred adapter edge has no native counterpart and is added.
					expect(merged.value).toContainEqual(adapterInferred);
				}
			}
			expect(adapter.calls).toEqual([PATH]);
			expect(invalidations).toEqual([[PATH]]);
			await composite.whenIdle();
			expect(invalidations).toEqual([[PATH]]);
		});

		it('stores no cache entry for a failed refresh and retries only on the next cache-miss read', async () => {
			const unavailable: IntegrationError = { kind: 'unavailable', adapter: 'breadcrumbs' };
			const { composite, adapter, invalidations } = harness({
				adapter: new FakeCompositeAdapter(() => Promise.resolve(failure(unavailable))),
			});
			expect(composite.edgesForPath(PATH)).toEqual(ok([]));
			await composite.whenIdle();
			expect(adapter.calls).toEqual([PATH]);
			expect(invalidations).toEqual([]);
			expect(composite.edgesForPath(PATH)).toEqual(ok([]));
			expect(adapter.calls).toEqual([PATH, PATH]);
		});

		it('stores no cache entry for a garbage refresh result', async () => {
			const garbage = { ok: true, value: 'garbage' } as unknown as IntegrationResult<
				readonly TypedEdge[]
			>;
			const { composite, adapter, invalidations } = harness({
				adapter: new FakeCompositeAdapter(() => Promise.resolve(garbage)),
			});
			expect(composite.edgesForPath(PATH)).toEqual(ok([]));
			await composite.whenIdle();
			expect(invalidations).toEqual([]);
			expect(composite.edgesForPath(PATH)).toEqual(ok([]));
			expect(adapter.calls).toEqual([PATH, PATH]);
		});

		it('stores no cache entry for an array of malformed edges', async () => {
			const garbage = {
				ok: true,
				value: [null, { source: 'notes/alpha.md' }],
			} as unknown as IntegrationResult<readonly TypedEdge[]>;
			const { composite, adapter, invalidations } = harness({
				adapter: new FakeCompositeAdapter(() => Promise.resolve(garbage)),
			});
			expect(composite.edgesForPath(PATH)).toEqual(ok([]));
			await composite.whenIdle();
			expect(invalidations).toEqual([]);
			expect(composite.edgesForPath(PATH)).toEqual(ok([]));
			expect(adapter.calls).toEqual([PATH, PATH]);
		});

		it('never throws or leaves a rejection unhandled when the adapter rejects or throws synchronously', async () => {
			const rejecting = harness({
				adapter: new FakeCompositeAdapter(() => Promise.reject(new Error('boom'))),
			});
			expect(rejecting.composite.edgesForPath(PATH)).toEqual(ok([]));
			await rejecting.composite.whenIdle();
			expect(rejecting.invalidations).toEqual([]);

			const throwingAdapter: CompositeAdapterPort = {
				isAvailable: () => true,
				edgesForPath: () => {
					throw new Error('sync boom');
				},
			};
			const native = new FakeNativeSource();
			const composite = createCompositeMetadataSource({
				native,
				adapter: throwingAdapter,
				breaker: new FakeBreaker(),
			});
			expect(composite.edgesForPath(PATH)).toEqual(ok([]));
			await composite.whenIdle();
		});
	});

	describe('breaker state changes', () => {
		it('clears cached edges, invalidates every tracked path once and discards a late refresh resolution', async () => {
			let settle: (result: IntegrationResult<readonly TypedEdge[]>) => void = () => undefined;
			const adapter = new FakeCompositeAdapter(
				() =>
					new Promise<IntegrationResult<readonly TypedEdge[]>>((resolve) => {
						settle = resolve;
					}),
			);
			const { composite, breaker, invalidations } = harness({ adapter });
			composite.edgesForPath(PATH);
			expect(adapter.calls).toEqual([PATH]);

			breaker.transition('open');
			expect(invalidations).toEqual([[PATH]]);

			// The late resolution must not write the cache nor emit a second invalidation.
			settle(success([edge({ provenance: 'integration' })]));
			await flush();
			expect(invalidations).toEqual([[PATH]]);

			// Back to closed: a fresh read proves the late edge was never cached.
			breaker.transition('closed');
			composite.edgesForPath(PATH);
			expect(adapter.calls).toEqual([PATH, PATH]);
		});

		it('keeps the cache across a closed-state no-op and ignores transitions into closed', async () => {
			const { composite, adapter, breaker, invalidations } = harness();
			composite.edgesForPath(PATH);
			await composite.whenIdle();
			expect(invalidations).toEqual([[PATH]]);
			breaker.transition('closed');
			composite.edgesForPath(PATH);
			expect(adapter.calls).toEqual([PATH]);
			expect(invalidations).toEqual([[PATH]]);
		});
	});

	describe('bounds and disposal', () => {
		it('evicts the oldest cache entry at maxPaths', async () => {
			const { composite, adapter } = harness({ maxPaths: 2 });
			for (const path of [PATH, OTHER, THIRD]) {
				composite.edgesForPath(path);
				await composite.whenIdle();
			}
			expect(adapter.calls).toEqual([PATH, OTHER, THIRD]);
			// The first entry was evicted; the last two are still cached.
			composite.edgesForPath(OTHER);
			composite.edgesForPath(THIRD);
			expect(adapter.calls).toEqual([PATH, OTHER, THIRD]);
			composite.edgesForPath(PATH);
			expect(adapter.calls).toEqual([PATH, OTHER, THIRD, PATH]);
		});

		it('caps in-flight refreshes at maxPaths', () => {
			const adapter = new FakeCompositeAdapter(() => new Promise(() => undefined));
			const { composite } = harness({ adapter, maxPaths: 1 });
			composite.edgesForPath(PATH);
			composite.edgesForPath(OTHER);
			expect(adapter.calls).toEqual([PATH]);
		});

		it('defaults maxPaths to the shared bound', () => {
			expect(COMPOSITE_MAX_PATHS).toBe(5000);
		});

		it('dispose unsubscribes, clears state and is idempotent', async () => {
			const { composite, breaker, adapter } = harness();
			composite.edgesForPath(PATH);
			await composite.whenIdle();
			expect(breaker.listenerCount).toBe(1);
			composite.dispose();
			expect(breaker.listenerCount).toBe(0);
			expect(() => composite.dispose()).not.toThrow();
			// Nothing is cached after dispose, so the next read schedules a fresh refresh.
			composite.edgesForPath(PATH);
			expect(adapter.calls).toEqual([PATH, PATH]);
		});
	});
});
