import { describe, expect, it, vi } from 'vitest';
import type {
	AutomationBatchResult,
	HealerAutomationApi,
} from '../../src/automation/api';
import { createSghUriHandler } from '../../src/automation/uri';
import type { Result } from '../../src/model/errors';
import type { RepairError } from '../../src/core/repair/repairPlan';
import { createFakeNotifier } from './fakes';
import { makeAnalysisReport } from './fixtures';

/** Spy facade matching the five-method contract; defaults to a typed not_run metrics state. */
function spyAutomation(): HealerAutomationApi {
	const okBatch: Result<AutomationBatchResult, RepairError> = {
		ok: false,
		error: { kind: 'vault', message: 'unused' },
	};
	return {
		runAnalysis: vi.fn(async () => ({ ok: true as const, value: makeAnalysisReport() })),
		getSuggestions: vi.fn(() => ({ ok: true as const, value: [] })),
		getMetrics: vi.fn(() => ({ ok: false as const, error: { kind: 'not_run' as const } })),
		executeBatch: vi.fn(async () => okBatch),
		undoBatch: vi.fn(async () => okBatch),
	};
}

describe('sgh URI handler', () => {
	it('rejects an unknown or missing op with a typed parse notice and zero facade calls', async () => {
		const automation = spyAutomation();
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
		});

		await handler({ action: 'sgh', op: 'bogus' });
		await handler({ action: 'sgh' });

		expect(notifier.messages).toEqual([
			'Semantic Graph Healer: automation failed (parse)',
			'Semantic Graph Healer: automation failed (parse)',
		]);
		expect(automation.runAnalysis).not.toHaveBeenCalled();
		expect(automation.getSuggestions).not.toHaveBeenCalled();
		expect(automation.getMetrics).not.toHaveBeenCalled();
	});

	it('accepts action sgh with optional vault and rejects a token param with zero calls', async () => {
		const automation = spyAutomation();
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
		});

		await handler({ action: 'sgh', op: 'metrics', vault: 'MyVault' });

		expect(automation.getMetrics).toHaveBeenCalledTimes(1);
		expect(notifier.messages).toEqual(['Semantic Graph Healer: automation failed (not_run)']);

		await handler({ action: 'sgh', op: 'metrics', token: 'forged' });

		expect(automation.getMetrics).toHaveBeenCalledTimes(1);
		expect(notifier.messages[1]).toBe('Semantic Graph Healer: automation failed (parse)');
	});
});
