import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DetectionReport, Finding } from '../../src/core/detection/types';
import Dashboard from '../../src/ui/Dashboard.svelte';
import ReasoningShell from '../../src/ui/ReasoningShell.svelte';
import { DashboardStore } from '../../src/ui/dashboardStore.svelte';
import {
	NULL_RATIONALE_SUPPLIER,
	type RationaleSupplier,
	type TribunalRationale,
} from '../../src/ui/graphDetail';
import { OllamaAdapter } from '../../src/ai/ollamaAdapter';
import { TribunalService } from '../../src/ai/tribunal';
import { FakeTransport } from '../ai/fakeTransport';

/**
 * Reasoning shell contract (VIW-04): a pure presentational tab over a nullable
 * rationale supplier. Null renders the locked unavailable sentence verbatim;
 * a supplied rationale renders verdict, per-model rows, and consensus as text.
 * The default supplier returns null - no producer is invented this phase.
 */

const LOCKED = 'Tribunal rationale unavailable until the semantic and AI layer is available.';

function makeFinding(overrides: Partial<Finding> = {}): Finding {
	return {
		id: 'finding-1',
		kind: 'orphan',
		confidence: 0.9,
		notes: ['notes/A.md'],
		explanation: 'Note has no incoming links',
		suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
		...overrides,
	};
}

function makeReport(findings: readonly Finding[]): DetectionReport {
	return {
		findings,
		health: {
			connectivity: 0.87,
			linkIntegrity: 0.92,
			structure: 0.75,
			freshness: 1,
			densityBand: 'sparse',
		},
		metrics: [],
		summary: {
			notes: 3,
			edges: 2,
			unresolved: 0,
			maxInDegree: 1,
			maxOutDegree: 1,
			communityCount: 1,
			density: 0.5,
			densityBand: 'sparse',
		},
		canvas: { canvases: 0, parsed: 0, skipped: [], danglingEdges: 0, findings: [] },
		generatedAt: 1,
		graph: { nodes: 3, edges: 2, unresolved: 0 },
		factCoverage: { notesWithFacts: 3, totalNotes: 3 },
		detectorErrors: [],
	};
}

const cleanups: Array<() => void> = [];

afterEach(async () => {
	while (cleanups.length > 0) cleanups.pop()?.();
	await Promise.resolve();
});

function mountShell(finding: Finding, rationale: TribunalRationale | null): HTMLElement {
	const container = createDiv();
	document.body.appendChild(container);
	const component = mount(ReasoningShell, { target: container, props: { finding, rationale } });
	flushSync();
	cleanups.push(() => {
		void unmount(component);
		container.remove();
	});
	return container;
}

function mountDashboard(
	findings: readonly Finding[],
	rationaleSupplier?: RationaleSupplier,
): HTMLElement {
	const container = createDiv();
	document.body.appendChild(container);
	const reports = new EventTarget();
	const store = new DashboardStore({ reports, getLastReport: () => makeReport(findings) });
	const props: Record<string, unknown> = {
		store,
		onRepair: vi.fn<(finding: Finding) => void>(),
		onApplyAll: vi.fn<(ids: readonly string[]) => void>(),
		onIgnore: vi.fn<(finding: Finding) => void>(),
		viewportHeightOverride: 440,
	};
	if (rationaleSupplier !== undefined) props['rationaleSupplier'] = rationaleSupplier;
	const component = mount(Dashboard, { target: container, props });
	flushSync();
	cleanups.push(() => {
		void unmount(component);
		store.dispose();
		container.remove();
	});
	return container;
}

describe('reasoning shell', () => {
	it('renders the locked empty state and no verdict/model rows when rationale is null', () => {
		const container = mountShell(makeFinding(), null);
		expect(container.textContent).toContain(LOCKED);
		expect(container.querySelector('.sgh-reasoning-verdict')).toBeNull();
		expect(container.querySelectorAll('.sgh-reasoning-model-row')).toHaveLength(0);
		expect(container.querySelector('.sgh-reasoning-consensus')).toBeNull();
	});

	it('renders verdict, each model row, and consensus as text when supplied', () => {
		const rationale: TribunalRationale = {
			verdict: 'STABLE',
			models: [
				{ model: 'model-a', verdict: 'STABLE', rationale: 'Links look intact', confidence: 0.9 },
				{ model: 'model-b', verdict: 'STABLE', rationale: 'No conflict found', confidence: 0.75 },
			],
			consensus: 'Both models agree the finding is stable.',
		};
		const container = mountShell(makeFinding(), rationale);
		expect(container.textContent).not.toContain(LOCKED);
		const verdict = container.querySelector('.sgh-reasoning-verdict');
		expect(verdict?.textContent).toContain('STABLE');
		const rows = Array.from(container.querySelectorAll('.sgh-reasoning-model-row'));
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain('model-a');
		expect(rows[0]?.textContent).toContain('STABLE');
		expect(rows[0]?.textContent).toContain('90%');
		expect(rows[0]?.textContent).toContain('Links look intact');
		expect(rows[1]?.textContent).toContain('model-b');
		expect(rows[1]?.textContent).toContain('75%');
		expect(container.querySelector('.sgh-reasoning-consensus')?.textContent).toContain(
			'Both models agree the finding is stable.',
		);
	});

	it('selects the finding and activates the reasoning tab through Dashboard, unknown id resolves null', () => {
		const known = makeFinding({ id: 'finding-known' });
		const unknown = makeFinding({ id: 'finding-other' });
		const supplier: RationaleSupplier = (findingId) =>
			findingId === 'finding-known'
				? {
						verdict: 'CONFLICT',
						models: [
							{ model: 'model-x', verdict: 'CONFLICT', rationale: 'Conflicting signals', confidence: 0.6 },
						],
						consensus: 'Conflict consensus text.',
					}
				: null;
		const container = mountDashboard([known, unknown], supplier);
		// Click Reasoning on the known row.
		const knownRow = Array.from(container.querySelectorAll<HTMLElement>('.sgh-finding-row')).find(
			(row) => row.dataset.findingId === 'finding-known',
		);
		const knownBtn = knownRow?.querySelector<HTMLButtonElement>('.sgh-finding-reasoning');
		expect(knownBtn).not.toBeUndefined();
		knownBtn?.click();
		flushSync();
		const tab = container.querySelector<HTMLElement>('[data-tab="reasoning"]');
		expect(tab?.getAttribute('aria-selected')).toBe('true');
		const shell = container.querySelector('.sgh-reasoning-shell');
		expect(shell?.textContent).toContain('CONFLICT');
		expect(shell?.textContent).toContain('Conflict consensus text.');
		// Unknown id resolves null -> locked empty state.
		const otherRow = Array.from(container.querySelectorAll<HTMLElement>('.sgh-finding-row')).find(
			(row) => row.dataset.findingId === 'finding-other',
		);
		// Findings tab is hidden now; switch back via tab then click the other row.
		const findingsTab = container.querySelector<HTMLElement>('[data-tab="findings"]');
		findingsTab?.click();
		flushSync();
		const otherRow2 = Array.from(container.querySelectorAll<HTMLElement>('.sgh-finding-row')).find(
			(row) => row.dataset.findingId === 'finding-other',
		);
		const otherBtn = (otherRow2 ?? otherRow)?.querySelector<HTMLButtonElement>('.sgh-finding-reasoning');
		expect(otherBtn).not.toBeUndefined();
		otherBtn?.click();
		flushSync();
		const shell2 = container.querySelector('.sgh-reasoning-shell');
		expect(shell2?.textContent).toContain(LOCKED);
	});

	it('renders a hostile rationale model name as literal text', () => {
		const hostile = '<img src=x onerror=alert(1)>';
		const container = mountShell(makeFinding(), {
			verdict: hostile,
			models: [{ model: hostile, verdict: 'STABLE', rationale: hostile, confidence: 0.5 }],
			consensus: hostile,
		});
		expect(container.textContent).toContain(hostile);
		expect(container.querySelector('img')).toBeNull();
	});

	it('renders the end-to-end verdict through the real TribunalService supplier after warming', async () => {
		const fake = new FakeTransport();
		const chat = (model: string): unknown => ({
			model,
			message: {
				role: 'assistant',
				content: '{"verdict":"STABLE","confidence":0.9,"rationale":"Links look intact"}',
			},
			prompt_eval_count: 10,
			eval_count: 5,
		});
		fake.route('primary.test/api/tags', { models: [{ name: 'model-primary' }] });
		fake.route('secondary.test/api/tags', { models: [{ name: 'model-secondary' }] });
		fake.route('primary.test/api/chat', chat('model-primary'));
		fake.route('secondary.test/api/chat', chat('model-secondary'));
		const service = new TribunalService({
			primary: new OllamaAdapter({ transport: fake.transport, endpoint: 'http://primary.test', model: 'model-primary' }),
			secondary: new OllamaAdapter({
				transport: fake.transport,
				endpoint: 'http://secondary.test',
				model: 'model-secondary',
			}),
		});
		const finding = makeFinding({ id: 'finding-e2e' });
		await service.warmReport([finding]);
		const rationale = service.rationaleFor(finding.id);
		expect(rationale?.consensus).toBe('agree');
		const container = mountShell(finding, rationale);
		expect(container.textContent).not.toContain(LOCKED);
		expect(container.querySelector('.sgh-reasoning-verdict')?.textContent).toContain('STABLE');
		const rows = Array.from(container.querySelectorAll('.sgh-reasoning-model-row'));
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain('model-primary');
		expect(rows[1]?.textContent).toContain('model-secondary');
		expect(container.querySelector('.sgh-reasoning-consensus')?.textContent).toContain('agree');
	});

	it('renders hostile model rationale text as inert text through the real supplier', async () => {
		const hostile = '<img src=x onerror=alert(1)>';
		const fake = new FakeTransport();
		const chat = (model: string): unknown => ({
			model,
			message: {
				role: 'assistant',
				content: `WINNER: [[Home]] | SCORE: 50% | WHY: ${hostile} looks fine`,
			},
			prompt_eval_count: 10,
			eval_count: 5,
		});
		fake.route('primary.test/api/tags', { models: [{ name: 'model-primary' }] });
		fake.route('secondary.test/api/tags', { models: [{ name: 'model-secondary' }] });
		fake.route('primary.test/api/chat', chat('model-primary'));
		fake.route('secondary.test/api/chat', chat('model-secondary'));
		const service = new TribunalService({
			primary: new OllamaAdapter({ transport: fake.transport, endpoint: 'http://primary.test', model: 'model-primary' }),
			secondary: new OllamaAdapter({
				transport: fake.transport,
				endpoint: 'http://secondary.test',
				model: 'model-secondary',
			}),
		});
		const finding = makeFinding({ id: 'finding-hostile' });
		await service.reasonAbout(finding);
		const container = mountShell(finding, service.rationaleFor(finding.id));
		expect(container.textContent).toContain(hostile);
		expect(container.querySelector('img')).toBeNull();
	});

	it('has no AI/provider data path: the default supplier returns null', () => {
		expect(NULL_RATIONALE_SUPPLIER('any-finding')).toBeNull();
		expect(NULL_RATIONALE_SUPPLIER('')).toBeNull();
		// Dashboard without a supplier shows the locked empty state.
		const container = mountDashboard([makeFinding({ id: 'finding-default' })]);
		const row = Array.from(container.querySelectorAll<HTMLElement>('.sgh-finding-row')).find(
			(el) => el.dataset.findingId === 'finding-default',
		);
		row?.querySelector<HTMLButtonElement>('.sgh-finding-reasoning')?.click();
		flushSync();
		expect(container.querySelector('.sgh-reasoning-shell')?.textContent).toContain(LOCKED);
	});
});
