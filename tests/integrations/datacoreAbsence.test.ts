import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import { CircuitBreaker } from '../../src/integrations/breaker';
import { createDatacoreAdapter } from '../../src/integrations/datacore';
import type { IntegrationError } from '../../src/integrations/ports';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';
import { baselineReportPair, runReportPair } from './absenceHarness';
import { createDatacoreFake, createDeferred } from './fakes';

/**
 * Absence-path proof for the Datacore adapter: every hostile surface mode
 * (absent, sync-throwing, rejecting, never-resolving, garbage) returns a typed
 * IntegrationError, the breaker opens after consecutive failures and stops
 * calling the api, timers return to baseline, and DetectionReport/AnalysisReport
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

/** One hostile plugin surface per failure mode, each on the pinned 0.1 line. */
const hostilePlugins = (): unknown[] => [
	undefined,
	{},
	{
		manifest: { id: 'datacore', name: 'Datacore', version: '0.1.29' },
		api: {
			page: () => {
				throw new Error('sync page boom');
			},
			tryQuery: () => {
				throw new Error('sync query boom');
			},
		},
	},
	{
		manifest: { id: 'datacore', name: 'Datacore', version: '0.1.29' },
		api: {
			page: () => Promise.reject(new Error('page rejected')),
			tryQuery: () => Promise.reject(new Error('query rejected')),
		},
	},
	{
		manifest: { id: 'datacore', name: 'Datacore', version: '0.1.29' },
		api: {
			page: () => ({ $tags: 'garbage' }),
			tryQuery: () => ({ successful: true, value: 'garbage' }),
		},
	},
];

describe('Datacore adapter absence paths', () => {
	it('returns typed IntegrationError values for absent, throwing, rejecting and garbage surfaces', async () => {
		for (const plugin of hostilePlugins()) {
			const adapter = createDatacoreAdapter({
				plugin,
				breaker: new CircuitBreaker('datacore', { now: () => 0, constants: { retryBudget: 0 } }),
			});
			const page = await adapter.readPage('notes/alpha.md');
			const query = await adapter.tryQuery('LIST');
			expect(page.ok).toBe(false);
			expect(query.ok).toBe(false);
			for (const result of [page, query]) {
				if (!result.ok) expect(ERROR_KINDS).toContain(result.error.kind);
			}
		}
	});

	it('times out a never-resolving surface at the call timeout and clears every timer', async () => {
		vi.useFakeTimers();
		const baseline = vi.getTimerCount();
		const breaker = new CircuitBreaker('datacore', {
			now: () => 0,
			constants: { retryBudget: 0 },
		});
		const deferred = createDeferred();
		const adapter = createDatacoreAdapter({
			plugin: {
				manifest: { id: 'datacore', name: 'Datacore', version: '0.1.29' },
				api: { page: () => deferred.promise, tryQuery: () => deferred.promise },
			},
			breaker,
		});

		const pending = adapter.readPage('notes/alpha.md');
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
		deferred.release({});
		await Promise.resolve();
		expect(vi.getTimerCount()).toBe(baseline);
	});

	it('opens the breaker after consecutive failures, stops calling the api and recovers on a successful probe', async () => {
		let calls = 0;
		let fail = true;
		const plugin = {
			manifest: { id: 'datacore', name: 'Datacore', version: '0.1.29' },
			api: {
				page: () => {
					calls += 1;
					if (fail) throw new Error('boom');
					return { $tags: [], $links: [], $infields: {}, $sections: [] };
				},
			},
		};
		let now = 0;
		const breaker = new CircuitBreaker('datacore', {
			now: () => now,
			constants: { retryBudget: 0 },
		});
		const adapter = createDatacoreAdapter({ plugin, breaker });

		for (let attempt = 0; attempt < 2; attempt += 1) {
			const result = await adapter.readPage('notes/alpha.md');
			expect(result.ok).toBe(false);
		}
		expect(breaker.state).toBe('open');
		const callsBefore = calls;
		const blocked = await adapter.readPage('notes/alpha.md');
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) expect(blocked.error.kind).toBe('circuit_open');
		expect(calls).toBe(callsBefore);

		now += breaker.constants.cooldownMs;
		fail = false;
		const probe = await adapter.readPage('notes/alpha.md');
		expect(probe.ok).toBe(true);
		expect(breaker.state).toBe('closed');
	});

	it('is read-only: only page/tryQuery are read and no edge or write surface exists', async () => {
		const plugin = createDatacoreFake();
		const adapter = createDatacoreAdapter({
			plugin,
			breaker: new CircuitBreaker('datacore', { now: () => 0, constants: { retryBudget: 0 } }),
		});

		await adapter.readPage('notes/alpha.md');
		await adapter.tryQuery('LIST', 5);

		expect(plugin.pageCalls).toEqual(['notes/alpha.md']);
		expect(plugin.tryQueryCalls).toHaveLength(1);
		expect(plugin.queryCalls).toEqual([]);
		expect('write' in adapter).toBe(false);
		expect('edgesForPath' in adapter).toBe(false);
		expect(Object.keys(plugin.api).sort()).toEqual(['page', 'query', 'tryQuery']);
	});

	it('leaves DetectionReport and AnalysisReport deep-equal to the no-integration baseline after every failure mode', async () => {
		const baseline = await baselineReportPair();
		for (const plugin of hostilePlugins()) {
			const app = createConfiguredApp(MOCK_VAULT_FILES);
			const source = new NativeMetadataSource(app);
			const adapter = createDatacoreAdapter({
				plugin,
				breaker: new CircuitBreaker('datacore', { now: () => 0, constants: { retryBudget: 0 } }),
			});
			await adapter.readPage('notes/alpha.md');
			await adapter.tryQuery('LIST');

			const pair = await runReportPair(source);
			expect(pair.detection).toEqual(baseline.detection);
			expect(pair.analysis).toEqual(baseline.analysis);
		}
	}, 60_000);

	it('repeated failures over every markdown path produce no unhandled rejection and mutate no fixture', async () => {
		const snapshot = JSON.parse(JSON.stringify(MOCK_VAULT_FILES)) as Record<string, string>;
		const plugin = {
			manifest: { id: 'datacore', name: 'Datacore', version: '0.1.29' },
			api: {
				page: () => {
					throw new Error('boom');
				},
				tryQuery: () => Promise.reject(new Error('boom')),
			},
		};
		const breaker = new CircuitBreaker('datacore', { now: () => 0, constants: { retryBudget: 0 } });
		const adapter = createDatacoreAdapter({ plugin, breaker });
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on('unhandledRejection', onUnhandled);
		try {
			for (const path of Object.keys(MOCK_VAULT_FILES).filter((file) => file.endsWith('.md'))) {
				const page = await adapter.readPage(path);
				const query = await adapter.tryQuery(`FROM "${path}"`);
				expect(page.ok).toBe(false);
				expect(query.ok).toBe(false);
			}
			await new Promise((resolve) => window.setTimeout(resolve, 0));
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
		expect(unhandled).toEqual([]);
		expect(MOCK_VAULT_FILES).toEqual(snapshot);
	});
});
