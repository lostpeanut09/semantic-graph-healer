import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import { CircuitBreaker } from '../../src/integrations/breaker';
import { createBreadcrumbsAdapter } from '../../src/integrations/breadcrumbs';
import {
	createCompositeMetadataSource,
	type CompositeMetadataSource,
} from '../../src/integrations/compositeSource';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';
import { baselineReportPair, runReportPair } from './absenceHarness';

/**
 * Absence-path proof for the composite metadata source: with absent, throwing,
 * never-resolving and garbage Breadcrumbs surfaces mounted through the
 * composite, the real detection/analysis pipeline stays deep-equal to the
 * no-integration baseline, the breaker stops adapter calls once open, timers
 * return to baseline, no rejection is unhandled and no vault content changes.
 */

afterEach(() => {
	vi.useRealTimers();
});

const markdownPaths = (): string[] =>
	Object.keys(MOCK_VAULT_FILES).filter((file) => file.endsWith('.md'));

const makeBreaker = (): CircuitBreaker =>
	new CircuitBreaker('breadcrumbs', { now: () => 0, constants: { retryBudget: 0 } });

interface Mounted {
	readonly composite: CompositeMetadataSource;
	readonly breaker: CircuitBreaker;
	/** Counts real BCAPI get_neighbours calls of this scenario. */
	readonly calls: () => number;
}

/** Mounts one Breadcrumbs surface behind a composite over a fresh configured app. */
function mount(plugin: unknown, calls: () => number = () => 0): Mounted {
	const breaker = makeBreaker();
	const adapter = createBreadcrumbsAdapter({ plugin, breaker });
	const app = createConfiguredApp(MOCK_VAULT_FILES);
	const composite = createCompositeMetadataSource({
		native: new NativeMetadataSource(app),
		adapter,
		breaker,
	});
	return { composite, breaker, calls };
}

/** Reads every markdown path once through the composite (cache-miss or cached). */
function readAll(composite: CompositeMetadataSource): void {
	for (const path of markdownPaths()) composite.edgesForPath(path);
}

describe('CompositeMetadataSource absence paths', () => {
	it('keeps both reports baseline-identical for absent, throwing and garbage surfaces, with zero calls after open', async () => {
		const baseline = await baselineReportPair();
		let throwingCalls = 0;
		let garbageCalls = 0;
		const scenarios: Array<{ name: string; plugin: unknown; calls: () => number; opens: boolean }> = [
			{ name: 'absent', plugin: {}, calls: () => 0, opens: false },
			{
				name: 'throwing',
				plugin: {
					api: {
						get_neighbours: () => {
							throwingCalls += 1;
							throw new Error('sync boom');
						},
					},
				},
				calls: () => throwingCalls,
				opens: true,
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
				opens: true,
			},
		];
		for (const scenario of scenarios) {
			const { composite, breaker, calls } = mount(scenario.plugin, scenario.calls);
			const pair = await runReportPair(composite);
			await composite.whenIdle();
			expect(pair.detection, scenario.name).toEqual(baseline.detection);
			expect(pair.analysis, scenario.name).toEqual(baseline.analysis);
			if (scenario.opens) expect(breaker.state, scenario.name).toBe('open');
			const callsAtOpen = calls();
			readAll(composite);
			expect(calls(), scenario.name).toBe(callsAtOpen);
			composite.dispose();
		}
	}, 120_000);

	it('times out a never-resolving surface through the composite, restores the timer baseline and keeps both reports baseline-identical', async () => {
		vi.useFakeTimers();
		const baselineTimers = vi.getTimerCount();
		let calls = 0;
		const { composite, breaker } = mount(
			{
				api: {
					get_neighbours: () => {
						calls += 1;
						return new Promise(() => undefined);
					},
				},
			},
			() => calls,
		);
		const path = markdownPaths()[0] ?? 'notes/alpha.md';

		composite.edgesForPath(path);
		await vi.advanceTimersByTimeAsync(breaker.constants.callTimeoutMs);
		await composite.whenIdle();
		expect(calls).toBe(1);

		// The second consecutive failure opens the breaker and stops further calls.
		composite.edgesForPath(path);
		await vi.advanceTimersByTimeAsync(breaker.constants.callTimeoutMs);
		await composite.whenIdle();
		expect(breaker.state).toBe('open');
		expect(vi.getTimerCount()).toBe(baselineTimers);
		vi.useRealTimers();

		composite.edgesForPath(path);
		expect(calls).toBe(2);

		const baseline = await baselineReportPair();
		const pair = await runReportPair(composite);
		expect(pair.detection).toEqual(baseline.detection);
		expect(pair.analysis).toEqual(baseline.analysis);
		composite.dispose();
	}, 120_000);

	it('produces no unhandled rejection and never mutates vault content', async () => {
		const snapshot = JSON.parse(JSON.stringify(MOCK_VAULT_FILES)) as Record<string, string>;
		let rejectCalls = 0;
		const { composite, calls } = mount(
			{
				api: {
					get_neighbours: () => {
						rejectCalls += 1;
						return Promise.reject(new Error('boom'));
					},
				},
			},
			() => rejectCalls,
		);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on('unhandledRejection', onUnhandled);
		try {
			for (const path of markdownPaths()) composite.edgesForPath(path);
			await composite.whenIdle();
			await new Promise((resolve) => window.setTimeout(resolve, 0));
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
		expect(unhandled).toEqual([]);
		expect(calls()).toBeGreaterThan(0);
		expect(MOCK_VAULT_FILES).toEqual(snapshot);
		composite.dispose();
	}, 60_000);
});
