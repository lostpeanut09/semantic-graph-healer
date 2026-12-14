/**
 * Responsiveness and scaling gate for the whole-vault index pass (INF-11).
 *
 * A pass that blocks the main thread or degrades quadratically is invisible to functional
 * tests: this file measures the heartbeat gap (the automated proxy for main-thread blocking)
 * and the elapsed-time ratio across scales (machine-speed independent), alongside generous
 * absolute budgets calibrated from a recorded run. The 100k case runs only under
 * `npm run test:scale` (`--mode scale`) so the default suite stays fast.
 */
import { describe, expect, it } from 'vitest';
import { InlineGraphRunner } from '../../src/core/index/inlineGraphRunner';
import { VaultIndexService } from '../../src/core/index/vaultIndexService';
import {
	INDEX_SCHEMA_VERSION,
	type IndexMeta,
	type IndexStore,
	type NoteIndexRow,
	type PersistenceStatus,
} from '../../src/infra/indexedDbIndex';
import { LruCache } from '../../src/infra/lruCache';
import { SerialQueue } from '../../src/infra/serialQueue';
import { err, ok } from '../../src/model/errors';
import type { TypedEdge } from '../../src/model/graph';
import type { IMetadataSource } from '../../src/ports/metadataSource';
import { generateSyntheticVault } from '../fixtures/syntheticVault';
import { mulberry32 } from '../../src/core/analysis/random';

/** Scale mode is opt-in: `vitest run --mode scale` (the `test:scale` script) adds 100k. */
const SCALE_MODE = (import.meta as { env?: { MODE?: string } }).env?.MODE === 'scale';
const SCALES: readonly number[] = SCALE_MODE ? [1_000, 10_000, 100_000] : [1_000, 10_000];

/**
 * Absolute budgets in ms, from 04-RESEARCH Assumption A2 (1k < 1 s, 10k < 4 s, 100k < 20 s).
 * They are ASSUMED until a real run; the measured values are recorded in the plan SUMMARY.
 */
const BUDGET_MS: Readonly<Record<number, number>> = { 1_000: 1_000, 10_000: 4_000, 100_000: 20_000 };
// Per-scale main-thread block caps for the heartbeat proxy: generous over scheduler noise,
// tight enough that a missing yield (hundreds of ms to seconds) still fails loudly.
// The 50 ms bound at 1k and 10k is the must-have; each scale is measured three times and the
// median asserted, so one scheduler-noise outlier cannot flake the gate while a systematic
// block (an unyielded pass) still fails all three runs. 100k keeps 150: it runs only under
// `--mode scale` against a 100x workload and is not the must-have bound.
const MAX_GAP_MS: Readonly<Record<number, number>> = { 1_000: 50, 10_000: 50, 100_000: 150 };

/** Elapsed ms per scale, filled by the responsiveness tests for the ratio test below. */
const elapsedByScale = new Map<number, number>();

/** In-memory IndexStore: reconciliation reads it, the pass never writes (persistIndex off). */
class MemoryIndexStore implements IndexStore {
	readonly rows = new Map<string, NoteIndexRow>();
	meta: IndexMeta | null = { schemaVersion: INDEX_SCHEMA_VERSION, analyzedAt: null };

	get status(): PersistenceStatus {
		return 'active';
	}
	loadAll() {
		return Promise.resolve({ rows: [...this.rows.values()], dropped: [] });
	}
	putBatch(rows: readonly NoteIndexRow[]) {
		for (const row of rows) this.rows.set(row.path, row);
		return Promise.resolve();
	}
	deleteBatch(paths: readonly string[]) {
		for (const path of paths) this.rows.delete(path);
		return Promise.resolve();
	}
	readMeta() {
		return Promise.resolve(this.meta);
	}
	writeMeta(meta: IndexMeta) {
		this.meta = meta;
		return Promise.resolve();
	}
	clear() {
		this.rows.clear();
		return Promise.resolve();
	}
	close(): void {
		// In-memory: nothing to release.
	}
}

/** The synthetic vault behind the metadata port: path lookups over the generated edge map. */
function createSyntheticSource(edges: Map<string, TypedEdge[]>): IMetadataSource {
	const dirty = new Set<string>();
	return {
		get dirtyPaths() {
			return dirty;
		},
		edgesForPath(path) {
			const value = edges.get(path);
			return value ? ok(value) : err({ kind: 'not_found', path });
		},
		factsForPath(path) {
			// This bench never reads facts: the same typed error a vanished file produces.
			return err({ kind: 'not_found', path });
		},
		drainDirtyPaths() {
			const drained = [...dirty];
			dirty.clear();
			return drained;
		},
	};
}

/** Starts a 0 ms interval and records the longest gap between two beats, in ms. */
function startHeartbeat(): { stop: () => number } {
	let last = performance.now();
	let maxGap = 0;
	const id = window.setInterval(() => {
		const now = performance.now();
		maxGap = Math.max(maxGap, now - last);
		last = now;
	}, 0);
	return {
		stop: () => {
			window.clearInterval(id);
			// The stretch before stop is a real interval too: without it a pass shorter
			// than one timer tick would report no gap at all.
			maxGap = Math.max(maxGap, performance.now() - last);
			return maxGap;
		},
	};
}

interface ScaleResult {
	processed: number;
	elapsed: number;
	maxGap: number;
}

/** One whole-vault pass over `scale` synthetic notes, timed while the heartbeat runs. */
async function runWholeVaultPass(scale: number): Promise<ScaleResult> {
	const fixture = generateSyntheticVault(scale, 42);
	const service = new VaultIndexService({
		files: () => fixture.files,
		source: createSyntheticSource(fixture.edges),
		store: new MemoryIndexStore(),
		runner: new InlineGraphRunner(),
		cache: new LruCache<string, TypedEdge[]>({
			maxEntries: 500,
			maxBytes: 32 * 1024 * 1024,
			sizeOf: (edges) => JSON.stringify(edges).length,
		}),
		queue: new SerialQueue(),
		// Persistence is off so the measurement covers the pass, not debounced IDB writes.
		thresholds: { workerThreshold: 2000, maxBatchSize: 500, persistIndex: false },
	});
	const heartbeat = startHeartbeat();
	const started = performance.now();
	const result = await service.start();
	const elapsed = performance.now() - started;
	const maxGap = heartbeat.stop();
	return { processed: result.processed, elapsed, maxGap };
}

describe('generateSyntheticVault', () => {
	it('is deterministic for one seed and produces one file and edge list per note', () => {
		const first = generateSyntheticVault(50, 42);
		const second = generateSyntheticVault(50, 42);
		expect(first).toEqual(second);
		expect(first.files).toHaveLength(50);
		expect(first.edges.size).toBe(50);
		expect(first.files[0]?.path).toBe('notes/0.md');
	});

	it('draws a reproducible PRNG sequence and a different graph for a different seed', () => {
		const draw = mulberry32(7);
		const sequence = [draw(), draw(), draw()];
		const repeat = mulberry32(7);
		expect([repeat(), repeat(), repeat()]).toEqual(sequence);
		expect(generateSyntheticVault(50, 1).edges).not.toEqual(generateSyntheticVault(50, 2).edges);
	});
});

describe('index pipeline responsiveness', () => {
	for (const scale of SCALES) {
		it(
			`stays responsive at ${scale} nodes`,
			async () => {
				// Three passes per scale, asserting the median: one scheduler-noise outlier
				// cannot flip the verdict, while a systematic block (an unyielded pass) fails
				// all three runs.
				const runs: ScaleResult[] = [];
				for (let run = 0; run < 3; run++) runs.push(await runWholeVaultPass(scale));
				for (const run of runs) expect(run.processed).toBe(scale);

				const sorted = [...runs].sort((a, b) => a.maxGap - b.maxGap);
				const median = sorted[1];
				expect(median).toBeDefined();
				if (median === undefined) return;

				const cap = MAX_GAP_MS[scale] ?? 150;
				const gaps = runs.map((run) => run.maxGap.toFixed(1)).join(', ');
				const message = `${scale} nodes: maxGap runs [${gaps}] ms, median ${median.maxGap.toFixed(1)} ms, cap ${cap} ms`;
				// The measured gaps are the gate's evidence: printed so the 50 ms bound at 10k
				// is checkable from CI output, not just enforced (console is lint-restricted).
				process.stdout.write(`${message}\n`);
				// The heartbeat gap is the only automated proxy for main-thread blocking in jsdom.
				elapsedByScale.set(scale, median.elapsed);
				expect(median.maxGap, message).toBeLessThan(cap);
				expect(median.elapsed).toBeLessThan(BUDGET_MS[scale] ?? Number.POSITIVE_INFINITY);
			},
			(BUDGET_MS[scale] ?? 20_000) * 3 + 30_000,
		);
	}

	it('scales no worse than linearly-ish', () => {
		const small = elapsedByScale.get(1_000);
		const medium = elapsedByScale.get(10_000);
		expect(small).toBeDefined();
		expect(medium).toBeDefined();
		if (small === undefined || medium === undefined || small <= 0) return;
		// 10x nodes: linear ~10x, quadratic ~100x. 30 rejects quadratic with margin.
		expect(medium / small).toBeLessThan(30);
		if (SCALE_MODE) {
			const large = elapsedByScale.get(100_000);
			expect(large).toBeDefined();
			if (large !== undefined) {
				// 100x nodes: linear ~100x, quadratic ~10 000x. 400 rejects quadratic with margin.
				expect(large / small).toBeLessThan(400);
			}
		}
	});
});
