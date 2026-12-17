import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import { CircuitBreaker } from '../../src/integrations/breaker';
import type { IntegrationError } from '../../src/integrations/ports';
import { createSmartConnectionsAdapter } from '../../src/integrations/smartConnections';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';
import { baselineReportPair, runReportPair } from './absenceHarness';
import {
	createDeferred,
	createHiddenVaultReaderFake,
	createSmartConnectionsFakeEnv,
} from './fakes';

/**
 * Absence-path proof for the Smart Connections adapter: every hostile surface
 * mode (absent, throwing, never-resolving, garbage, 4.x externalized layout,
 * malformed/oversized hidden files) returns a typed IntegrationError, the
 * breaker opens after consecutive failures and stops calling env and reader,
 * timers return to baseline, no rejection is left unhandled, and
 * DetectionReport/AnalysisReport stay deep-equal to the no-integration
 * baseline.
 */

afterEach(() => {
	vi.useRealTimers();
});

const ERROR_KINDS: ReadonlyArray<IntegrationError['kind']> = [
	'circuit_open',
	'unavailable',
	'timeout',
	'parse',
	'unsupported_layout',
	'query_failed',
];

const makeBreaker = (retryBudget = 0): CircuitBreaker =>
	new CircuitBreaker('smart-connections', { now: () => 0, constants: { retryBudget } });

const gateOf = (ready: boolean): { hasSmartSimilarity: () => boolean } => ({
	hasSmartSimilarity: () => ready,
});

/** One hostile env surface per failure mode (absent handled by an empty plugin). */
const hostilePlugins = (): unknown[] => [
	undefined,
	{},
	{
		env: {
			smart_sources: {
				find_connections: () => {
					throw new Error('sync surface boom');
				},
			},
		},
	},
	{
		env: {
			smart_sources: {
				find_connections: () => Promise.reject(new Error('surface rejected')),
			},
		},
	},
	{
		env: {
			smart_sources: {
				find_connections: () => [
					{ path: 'notes/alpha.md', score: Number.NaN },
					{ path: '', score: 0.5 },
					{ path: 'notes/huge.md', score: Number.POSITIVE_INFINITY },
				],
			},
		},
	},
	{
		env: {
			smart_sources: {
				items: {},
				find_connections: () => ({ wrong: 'shape' }),
			},
		},
	},
];

describe('Smart Connections adapter absence paths', () => {
	it('returns typed IntegrationError values for absent, throwing, rejecting, garbage and 4.x surfaces', async () => {
		for (const plugin of hostilePlugins()) {
			const adapter = createSmartConnectionsAdapter({
				gate: gateOf(true),
				plugin,
				breaker: makeBreaker(),
			});
			const result = await adapter.findSimilar('notes/alpha.md');
			expect(result.ok).toBe(false);
			if (!result.ok) expect(ERROR_KINDS).toContain(result.error.kind);
		}

		const externalized = createSmartConnectionsAdapter({
			gate: gateOf(false),
			plugin: {},
			reader: createHiddenVaultReaderFake({ files: { '.smart-env/smart_env.json': '{}' } }),
			breaker: makeBreaker(),
		});
		const layout = await externalized.findSimilar('notes/alpha.md');
		expect(layout.ok).toBe(false);
		if (!layout.ok) expect(layout.error.kind).toBe('unsupported_layout');

		const malformedFiles = createSmartConnectionsAdapter({
			gate: gateOf(false),
			plugin: {},
			reader: createHiddenVaultReaderFake({
				files: { '.smart-env/multi/broken.ajson': '{ not json' },
			}),
			breaker: makeBreaker(),
		});
		const malformed = await malformedFiles.findSimilar('notes/alpha.md');
		expect(malformed.ok).toBe(false);
		if (!malformed.ok) expect(ERROR_KINDS).toContain(malformed.error.kind);
	});

	it('times out a never-resolving surface at the call timeout and clears every timer', async () => {
		vi.useFakeTimers();
		const baseline = vi.getTimerCount();
		const breaker = makeBreaker();
		const deferred = createDeferred();
		const adapter = createSmartConnectionsAdapter({
			gate: gateOf(true),
			plugin: { env: { smart_sources: { items: {}, find_connections: () => deferred.promise } } },
			breaker,
		});

		const pending = adapter.findSimilar('notes/alpha.md');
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
		deferred.release([]);
		await Promise.resolve();
		expect(vi.getTimerCount()).toBe(baseline);
	});

	it('opens the breaker after consecutive failures and stops calling env and reader', async () => {
		let envCalls = 0;
		const plugin = {
			env: {
				smart_sources: {
					find_connections: () => {
						envCalls += 1;
						throw new Error('boom');
					},
				},
			},
		};
		const reader = createHiddenVaultReaderFake();
		const breaker = makeBreaker();
		const adapter = createSmartConnectionsAdapter({
			gate: gateOf(true),
			plugin,
			reader,
			breaker,
		});

		for (let attempt = 0; attempt < 2; attempt += 1) {
			const result = await adapter.findSimilar('notes/alpha.md');
			expect(result.ok).toBe(false);
		}
		expect(breaker.state).toBe('open');
		const envCallsBefore = envCalls;
		const readerCallsBefore = reader.calls.length;
		const blocked = await adapter.findSimilar('notes/alpha.md');
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) expect(blocked.error.kind).toBe('circuit_open');
		expect(envCalls).toBe(envCallsBefore);
		expect(reader.calls.length).toBe(readerCallsBefore);
	});

	it('leaves DetectionReport and AnalysisReport deep-equal to the no-integration baseline after every failure mode', async () => {
		const baseline = await baselineReportPair();
		const scenarios = [
			{ gate: false, plugin: {}, reader: createHiddenVaultReaderFake() },
			{
				gate: true,
				plugin: {
					env: {
						smart_sources: {
							find_connections: () => {
								throw new Error('boom');
							},
						},
					},
				},
				reader: createHiddenVaultReaderFake({ files: { '.smart-env/multi/broken.ajson': '{' } }),
			},
			{
				gate: true,
				plugin: { env: createSmartConnectionsFakeEnv({ findConnections: () => null }) },
				reader: createHiddenVaultReaderFake({
					files: { '.smart-env/smart_env.json': '{}' },
				}),
			},
		];
		for (const scenario of scenarios) {
			const app = createConfiguredApp(MOCK_VAULT_FILES);
			const source = new NativeMetadataSource(app);
			const adapter = createSmartConnectionsAdapter({
				gate: gateOf(scenario.gate),
				plugin: scenario.plugin,
				reader: scenario.reader,
				breaker: makeBreaker(),
			});
			for (const path of Object.keys(MOCK_VAULT_FILES).filter((file) => file.endsWith('.md'))) {
				await adapter.findSimilar(path);
			}
			const pair = await runReportPair(source);
			expect(pair.detection).toEqual(baseline.detection);
			expect(pair.analysis).toEqual(baseline.analysis);
		}
	}, 60_000);

	it('repeated failures over every markdown path produce no unhandled rejection and no fixture mutation', async () => {
		const snapshot = JSON.parse(JSON.stringify(MOCK_VAULT_FILES)) as Record<string, string>;
		const plugin = {
			env: {
				smart_sources: {
					find_connections: () => {
						throw new Error('boom');
					},
					search: () => Promise.reject(new Error('boom')),
				},
			},
		};
		const reader = createHiddenVaultReaderFake({
			files: { '.smart-env/multi/broken.ajson': '{' },
		});
		const adapter = createSmartConnectionsAdapter({
			gate: gateOf(true),
			plugin,
			reader,
			breaker: makeBreaker(),
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on('unhandledRejection', onUnhandled);
		try {
			for (const path of Object.keys(MOCK_VAULT_FILES).filter((file) => file.endsWith('.md'))) {
				const result = await adapter.findSimilar(path);
				expect(result.ok).toBe(false);
			}
			await new Promise((resolve) => window.setTimeout(resolve, 0));
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
		expect(unhandled).toEqual([]);
		expect(MOCK_VAULT_FILES).toEqual(snapshot);
		expect('write' in reader).toBe(false);
	});
});
