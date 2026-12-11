import { Notice } from 'obsidian';
import type { App } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import {
	CAPABILITY_CANDIDATES,
	CapabilityMatrix,
} from '../../src/services/capabilityMatrix';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';

afterEach(() => vi.restoreAllMocks());

/**
 * The public `obsidian.d.ts` has no `App.plugins` — it is an `@unofficial` obsidian-typings
 * augmentation. The mock's real registry lives behind that same key, so one cast reaches it here
 * exactly as the production module reaches it (Pitfall P7).
 */
interface PluginsMock {
	enabledPlugins: Set<string>;
	manifests: Record<string, { id?: string; name?: string; version?: string }>;
	plugins: Record<string, { api?: unknown; manifest?: unknown } | undefined>;
	registerPlugin__(id: string, plugin: unknown): void;
}
const pluginsOf = (app: App): PluginsMock =>
	(app as unknown as { plugins: PluginsMock }).plugins;

/** A stand-in that carries a manifest files itself in `manifests` via `registerPlugin__`. */
const installed = (id: string, extra: { api?: unknown } = {}) => ({
	manifest: { id, name: id, version: '1.0.0' },
	...extra,
});

type NoticeHook = { constructor__(message: DocumentFragment | string, duration?: number): void };
const noticeSpy = () => vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');

describe('CapabilityMatrix', () => {
	describe('four-state record', () => {
		it('records every candidate missing in a vault with no plugins', () => {
			const matrix = new CapabilityMatrix(createConfiguredApp());
			matrix.evaluate();

			expect(matrix.records()).toHaveLength(CAPABILITY_CANDIDATES.length);
			expect(matrix.records().every((record) => record.state === 'missing')).toBe(true);
			expect(matrix.missingIds()).toEqual([...CAPABILITY_CANDIDATES]);
			expect(
				matrix.missingLabels().every((label) => label.startsWith('Install ') && label.includes(' to enable ')),
			).toBe(true);
		});

		it('resolves enabled when the plugin has no api', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('datacore', installed('datacore'));
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.stateOf('datacore')).toBe('enabled');
			expect(matrix.isMissing('datacore')).toBe(false);
		});

		it('resolves api-ready when the plugin exposes an api', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('datacore', installed('datacore', { api: {} }));
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.stateOf('datacore')).toBe('api-ready');
		});

		it('records installed but disabled when only the manifest is present', () => {
			const app = createConfiguredApp();
			// Pitfall P8: the mock cannot represent installed-but-disabled through its normal API.
			pluginsOf(app).manifests['breadcrumbs'] = {
				id: 'breadcrumbs',
				name: 'Breadcrumbs',
				version: '4.22.1',
			};
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.stateOf('breadcrumbs')).toBe('installed');
			expect(matrix.isMissing('breadcrumbs')).toBe(false);
		});
	});

	describe('user-visible gate', () => {
		it('shows a Notice when a gated command runs without its dependency', () => {
			const spy = noticeSpy();
			const matrix = new CapabilityMatrix(createConfiguredApp());
			matrix.evaluate();

			expect(matrix.gate('breadcrumbs', 'hierarchy view')).toBe(false);
			expect(spy).toHaveBeenCalledTimes(1);
			const message = spy.mock.calls[0]?.[0] as string;
			expect(message).toContain('Breadcrumbs');
			expect(message).toContain('hierarchy view');
		});

		it('does not show a Notice when the dependency is present', () => {
			const spy = noticeSpy();
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('datacore', installed('datacore', { api: {} }));
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.gate('datacore', 'advanced queries')).toBe(true);
			expect(spy).not.toHaveBeenCalled();
		});

		it('blocks an installed but disabled dependency with an enable Notice', () => {
			const spy = noticeSpy();
			const app = createConfiguredApp();
			// Pitfall P8: the mock cannot represent installed-but-disabled through its normal API.
			pluginsOf(app).manifests['breadcrumbs'] = {
				id: 'breadcrumbs',
				name: 'Breadcrumbs',
				version: '4.22.1',
			};
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.stateOf('breadcrumbs')).toBe('installed');
			expect(matrix.gate('breadcrumbs', 'hierarchy view')).toBe(false);
			expect(spy).toHaveBeenCalledTimes(1);
			const message = spy.mock.calls[0]?.[0] as string;
			expect(message).toContain('Enable');
			expect(message).toContain('Breadcrumbs');
			expect(message).toContain('hierarchy view');
		});

		it('blocks an enabled dependency without an api with an update Notice', () => {
			const spy = noticeSpy();
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('datacore', installed('datacore'));
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.stateOf('datacore')).toBe('enabled');
			expect(matrix.gate('datacore', 'advanced queries')).toBe(false);
			expect(spy).toHaveBeenCalledTimes(1);
			const message = spy.mock.calls[0]?.[0] as string;
			expect(message).toContain('Update');
		});
	});

	describe('summary line', () => {
		it('reports zero ready and every install label with no plugins', () => {
			const matrix = new CapabilityMatrix(createConfiguredApp());
			matrix.evaluate();

			const summary = matrix.summary();
			expect(summary).toContain('0/4 optional dependencies ready');
			expect(summary.match(/Install /g)).toHaveLength(CAPABILITY_CANDIDATES.length);
		});

		it('counts only api-ready dependencies and drops their label', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('datacore', installed('datacore', { api: {} }));
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			const summary = matrix.summary();
			expect(summary).toContain('1/4 optional dependencies ready');
			expect(summary).not.toContain('datacore');
		});

		it('reports all ready without any install label', () => {
			const app = createConfiguredApp();
			for (const id of CAPABILITY_CANDIDATES) {
				pluginsOf(app).registerPlugin__(id, installed(id, { api: {} }));
			}
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.summary()).toBe('4/4 optional dependencies ready');
		});

		it('is sentence case: starts with a digit and carries no exclamation mark', () => {
			const matrix = new CapabilityMatrix(createConfiguredApp());
			matrix.evaluate();

			const summary = matrix.summary();
			expect(summary).toMatch(/^\d/);
			expect(summary).not.toContain('!');
		});
	});

	describe('core is never gated', () => {
		it('leaves core edges intact with datacore missing', () => {
			const app = createConfiguredApp(MOCK_VAULT_FILES);
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();
			expect(matrix.isMissing('datacore')).toBe(true);

			const source = new NativeMetadataSource(app);
			const edges = source.edgesForPath('notes/alpha.md');
			expect(edges.ok).toBe(true);
			if (edges.ok) expect(edges.value.length).toBeGreaterThan(0);
		});
	});
});
