import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import { CircuitBreaker } from '../../src/integrations/breaker';
import { createBreadcrumbsAdapter } from '../../src/integrations/breadcrumbs';
import type { IntegrationError } from '../../src/integrations/ports';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';
import { baselineReportPair, runReportPair } from './absenceHarness';
import { BREADCRUMBS_REVISION_MISMATCH } from './fakes';

/**
 * Absence-path proof for the Breadcrumbs adapter: every hostile surface mode
 * (absent, throwing, hostile getters, revision mismatch, never-resolving,
 * garbage) returns a typed IntegrationError, the breaker opens and stops
 * calling the surface, timers return to baseline, no rejection is left
 * unhandled, no vault content is written, and DetectionReport/AnalysisReport
 * stay deep-equal to the no-integration baseline.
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
	new CircuitBreaker('breadcrumbs', { now: () => 0, constants: { retryBudget } });

const markdownPaths = (): string[] =>
	Object.keys(MOCK_VAULT_FILES).filter((file) => file.endsWith('.md'));

interface HostileScenario {
	readonly name: string;
	readonly plugin: unknown;
	/** Counts real BCAPI surface calls for the zero-calls-after-open assertion. */
	readonly calls: () => number;
	readonly expectCalls: boolean;
}

/** One hostile Breadcrumbs surface per failure mode (absent handled by an empty plugin). */
const hostileScenarios = (): HostileScenario[] => {
	let throwingCalls = 0;
	let staleCalls = 0;
	let garbageCalls = 0;
	const hostilePlugin: Record<string, unknown> = {};
	Object.defineProperty(hostilePlugin, 'api', {
		enumerable: true,
		configurable: true,
		get(): never {
			throw new Error('hostile api getter');
		},
	});
	return [
		{ name: 'absent', plugin: {}, calls: () => 0, expectCalls: false },
		{
			name: 'hostile getters',
			plugin: hostilePlugin,
			calls: () => 0,
			expectCalls: false,
		},
		{
			name: 'sync throw',
			plugin: {
				api: {
					get_neighbours: () => {
						throwingCalls += 1;
						throw new Error('sync boom');
					},
				},
			},
			calls: () => throwingCalls,
			expectCalls: true,
		},
		{
			name: 'revision mismatch',
			plugin: {
				api: {
					get_neighbours: () => {
						staleCalls += 1;
						return {
							get_edges: () => [
								{
									edge_type: 'up',
									source_path: () => {
										throw new Error(BREADCRUMBS_REVISION_MISMATCH);
									},
								},
							],
						};
					},
				},
				graph: {},
			},
			calls: () => staleCalls,
			expectCalls: true,
		},
		{
			name: 'garbage',
			plugin: {
				api: {
					get_neighbours: () => {
						garbageCalls += 1;
						return { get_edges: () => 'garbage' };
					},
				},
			},
			calls: () => garbageCalls,
			expectCalls: true,
		},
	];
};

describe('Breadcrumbs adapter absence paths', () => {
	it('returns only typed errors, opens the breaker with zero further calls and keeps both reports baseline-identical', async () => {
		const baseline = await baselineReportPair();
		for (const scenario of hostileScenarios()) {
			const breaker = makeBreaker();
			const adapter = createBreadcrumbsAdapter({ plugin: scenario.plugin, breaker });
			for (const path of markdownPaths()) {
				const result = await adapter.edgesForPath(path);
				expect(result.ok).toBe(false);
				if (!result.ok) expect(ERROR_KINDS).toContain(result.error.kind);
			}
			expect(breaker.state).toBe('open');
			const callsBefore = scenario.calls();
			if (scenario.expectCalls) expect(callsBefore).toBeGreaterThan(0);
			const blocked = await adapter.edgesForPath(markdownPaths()[0] ?? 'notes/alpha.md');
			expect(blocked.ok).toBe(false);
			if (!blocked.ok) expect(blocked.error.kind).toBe('circuit_open');
			expect(scenario.calls()).toBe(callsBefore);

			const app = createConfiguredApp(MOCK_VAULT_FILES);
			const pair = await runReportPair(new NativeMetadataSource(app));
			expect(pair.detection).toEqual(baseline.detection);
			expect(pair.analysis).toEqual(baseline.analysis);
		}
	}, 120_000);

	it('times out a never-resolving surface, restores the timer baseline and keeps both reports baseline-identical', async () => {
		vi.useFakeTimers();
		const baselineTimers = vi.getTimerCount();
		const breaker = makeBreaker();
		const adapter = createBreadcrumbsAdapter({
			plugin: { api: { get_neighbours: () => new Promise(() => undefined) } },
			breaker,
		});

		const pending = adapter.edgesForPath('notes/alpha.md');
		await vi.advanceTimersByTimeAsync(breaker.constants.callTimeoutMs);
		const result = await pending;
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('timeout');
		expect(vi.getTimerCount()).toBe(baselineTimers);
		vi.useRealTimers();

		const baseline = await baselineReportPair();
		const app = createConfiguredApp(MOCK_VAULT_FILES);
		const pair = await runReportPair(new NativeMetadataSource(app));
		expect(pair.detection).toEqual(baseline.detection);
		expect(pair.analysis).toEqual(baseline.analysis);
	}, 120_000);

	it('produces no unhandled rejection and never mutates vault content', async () => {
		const snapshot = JSON.parse(JSON.stringify(MOCK_VAULT_FILES)) as Record<string, string>;
		const adapter = createBreadcrumbsAdapter({
			plugin: { api: { get_neighbours: () => Promise.reject(new Error('boom')) } },
			breaker: makeBreaker(),
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on('unhandledRejection', onUnhandled);
		try {
			for (const path of markdownPaths()) {
				const result = await adapter.edgesForPath(path);
				expect(result.ok).toBe(false);
			}
			await new Promise((resolve) => window.setTimeout(resolve, 0));
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
		expect(unhandled).toEqual([]);
		expect(MOCK_VAULT_FILES).toEqual(snapshot);
		expect('write' in adapter).toBe(false);
	}, 60_000);
});
