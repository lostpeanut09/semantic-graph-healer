import { Notice } from 'obsidian';
import type { App } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import {
	CAPABILITY_CANDIDATES,
	capabilityFeatureLabel,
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
const installed = (id: string, extra: Record<string, unknown> = {}) => ({
	manifest: { id, name: id, version: '1.0.0' },
	...extra,
});

/** The exact Datacore 0.1.29 api surface the deep probe requires: callable tryQuery + page. */
const datacoreApi = (overrides: Record<string, unknown> = {}) => ({
	tryQuery: (query: string) => {
		void query;
		return Promise.resolve({ successful: true, value: [] });
	},
	page: (path: string) => ({ $path: path }),
	...overrides,
});

/** A Datacore plugin-shaped fixture on the pinned 0.1 line (version overridable for probes). */
const datacoreReady = (version = '0.1.29', api: unknown = datacoreApi()) => ({
	manifest: { id: 'datacore', name: 'Datacore', version },
	api,
});

/** The exact Breadcrumbs 4.x BCAPI surface the deep probe requires. */
const breadcrumbsApi = (overrides: Record<string, unknown> = {}) => ({
	get_neighbours: (path?: string) => {
		void path;
		return undefined;
	},
	fields: [{ label: 'up' }],
	field_groups: [{ label: 'Directions', fields: ['up', 'down'] }],
	...overrides,
});

/** A Breadcrumbs plugin-shaped fixture on the moved 4.x line (version overridable for probes). */
const breadcrumbsReady = (version = '4.23.0', api: unknown = breadcrumbsApi()) => ({
	manifest: { id: 'breadcrumbs', name: 'Breadcrumbs', version },
	api,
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

		it('resolves api-ready when the plugin exposes the exact Datacore api', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('datacore', datacoreReady());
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
			pluginsOf(app).registerPlugin__('datacore', datacoreReady());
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
			pluginsOf(app).registerPlugin__('datacore', datacoreReady());
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			const summary = matrix.summary();
			expect(summary).toContain('1/4 optional dependencies ready');
			expect(summary).not.toContain('datacore');
		});

		it('reports all ready without any install label', () => {
			const app = createConfiguredApp();
			for (const id of CAPABILITY_CANDIDATES) {
				// Datacore, Breadcrumbs and Smart Connections are ready only through
				// their deep surface probes, so their all-ready fixtures carry the exact shapes.
				if (id === 'datacore') {
					pluginsOf(app).registerPlugin__('datacore', datacoreReady());
					continue;
				}
				if (id === 'breadcrumbs') {
					pluginsOf(app).registerPlugin__('breadcrumbs', breadcrumbsReady());
					continue;
				}
				const extra =
					id === 'smart-connections'
						? { api: {}, env: { smart_sources: { embeddings: { top_k: async () => [] } } } }
						: { api: {} };
				pluginsOf(app).registerPlugin__(id, installed(id, extra));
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

	describe('datacore deep probe', () => {
		it('is api-ready only for a 0.1-line manifest with callable tryQuery and page', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('datacore', datacoreReady());
			const matrix = new CapabilityMatrix(app);

			expect(matrix.hasDatacoreEnrichment()).toBe(false);
			matrix.evaluate();

			expect(matrix.stateOf('datacore')).toBe('api-ready');
			expect(matrix.hasDatacoreEnrichment()).toBe(true);
		});

		it('never flips to api-ready for a wrong version line, empty api or missing methods', () => {
			const variants: Array<[string, unknown]> = [
				['0.2.0', datacoreApi()],
				['1.0.0', datacoreApi()],
				['0.1.29', {}],
				['0.1.29', { tryQuery: async () => ({ successful: true, value: [] }) }],
				['0.1.29', { page: () => ({}) }],
			];
			for (const [version, api] of variants) {
				const app = createConfiguredApp();
				pluginsOf(app).registerPlugin__('datacore', datacoreReady(version, api));
				const matrix = new CapabilityMatrix(app);

				expect(() => matrix.evaluate()).not.toThrow();
				expect(matrix.stateOf('datacore')).toBe('enabled');
				expect(matrix.hasDatacoreEnrichment()).toBe(false);
			}
		});

		it('keeps absent, manifest-only and api-less Datacore in their lower states', () => {
			const absent = new CapabilityMatrix(createConfiguredApp());
			absent.evaluate();
			expect(absent.stateOf('datacore')).toBe('missing');
			expect(absent.hasDatacoreEnrichment()).toBe(false);

			const manifestOnlyApp = createConfiguredApp();
			pluginsOf(manifestOnlyApp).manifests['datacore'] = {
				id: 'datacore',
				name: 'Datacore',
				version: '0.1.29',
			};
			const manifestOnly = new CapabilityMatrix(manifestOnlyApp);
			manifestOnly.evaluate();
			expect(manifestOnly.stateOf('datacore')).toBe('installed');

			const apiLessApp = createConfiguredApp();
			pluginsOf(apiLessApp).registerPlugin__('datacore', installed('datacore'));
			const apiLess = new CapabilityMatrix(apiLessApp);
			apiLess.evaluate();
			expect(apiLess.stateOf('datacore')).toBe('enabled');
		});

		it('treats hostile getters on the plugin and api as unavailable without throwing', () => {
			const hostileApi: Record<string, unknown> = {};
			for (const key of ['tryQuery', 'page']) {
				Object.defineProperty(hostileApi, key, {
					enumerable: true,
					configurable: true,
					get(): never {
						throw new Error(`hostile api getter: ${key}`);
					},
				});
			}
			const hostilePlugin: Record<string, unknown> = {
				manifest: { id: 'datacore', name: 'Datacore', version: '0.1.29' },
			};
			Object.defineProperty(hostilePlugin, 'api', {
				enumerable: true,
				configurable: true,
				get(): never {
					throw new Error('hostile plugin getter: api');
				},
			});
			const cases: unknown[] = [hostilePlugin, datacoreReady('0.1.29', hostileApi)];
			for (const plugin of cases) {
				const app = createConfiguredApp();
				pluginsOf(app).registerPlugin__('datacore', plugin);
				const matrix = new CapabilityMatrix(app);

				expect(() => matrix.evaluate()).not.toThrow();
				expect(matrix.stateOf('datacore')).toBe('enabled');
				expect(matrix.hasDatacoreEnrichment()).toBe(false);
			}
		});

		it('exposes pluginFor as a guarded surface accessor', () => {
			const app = createConfiguredApp();
			const matrix = new CapabilityMatrix(app);
			expect(matrix.pluginFor('datacore')).toBeUndefined();

			const plugin = datacoreReady();
			pluginsOf(app).registerPlugin__('datacore', plugin);
			expect(matrix.pluginFor('datacore')).toBe(plugin);
			expect(matrix.pluginFor('excalibrain')).toBeUndefined();

			const hostilePlugins = pluginsOf(app) as unknown as { plugins: Record<string, unknown> };
			Object.defineProperty(hostilePlugins, 'plugins', {
				configurable: true,
				get(): never {
					throw new Error('hostile plugins registry');
				},
			});
			expect(() => matrix.pluginFor('datacore')).not.toThrow();
			expect(matrix.pluginFor('datacore')).toBeUndefined();
		});
	});

	describe('breadcrumbs deep probe', () => {
		it('is api-ready only for a 4.x manifest with callable get_neighbours and reachable fields/field_groups', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('breadcrumbs', breadcrumbsReady());
			const matrix = new CapabilityMatrix(app);

			expect(matrix.hasBreadcrumbsEdges()).toBe(false);
			matrix.evaluate();

			expect(matrix.stateOf('breadcrumbs')).toBe('api-ready');
			expect(matrix.hasBreadcrumbsEdges()).toBe(true);
			expect(matrix.pluginFor('breadcrumbs')).toBeDefined();
		});

		it('reaches api-ready through the global BCAPI fallback on a 4.x manifest', () => {
			const globals = globalThis as unknown as Record<string, unknown>;
			const previous = globals['BCAPI'];
			globals['BCAPI'] = breadcrumbsApi();
			try {
				const app = createConfiguredApp();
				pluginsOf(app).registerPlugin__('breadcrumbs', {
					manifest: { id: 'breadcrumbs', name: 'Breadcrumbs', version: '4.23.0' },
				});
				const matrix = new CapabilityMatrix(app);
				matrix.evaluate();

				expect(matrix.stateOf('breadcrumbs')).toBe('api-ready');
				expect(matrix.hasBreadcrumbsEdges()).toBe(true);
			} finally {
				if (previous === undefined) delete globals['BCAPI'];
				else globals['BCAPI'] = previous;
			}
		});

		it('never flips to api-ready for absent, disabled, 3.x, wrong-shape or hostile surfaces', () => {
			const absent = new CapabilityMatrix(createConfiguredApp());
			absent.evaluate();
			expect(absent.stateOf('breadcrumbs')).toBe('missing');
			expect(absent.hasBreadcrumbsEdges()).toBe(false);

			const manifestOnlyApp = createConfiguredApp();
			pluginsOf(manifestOnlyApp).manifests['breadcrumbs'] = {
				id: 'breadcrumbs',
				name: 'Breadcrumbs',
				version: '4.23.0',
			};
			const manifestOnly = new CapabilityMatrix(manifestOnlyApp);
			manifestOnly.evaluate();
			expect(manifestOnly.stateOf('breadcrumbs')).toBe('installed');
			expect(manifestOnly.hasBreadcrumbsEdges()).toBe(false);

			const hostileApi: Record<string, unknown> = {};
			for (const key of ['get_neighbours', 'fields', 'field_groups']) {
				Object.defineProperty(hostileApi, key, {
					enumerable: true,
					configurable: true,
					get(): never {
						throw new Error(`hostile api getter: ${key}`);
					},
				});
			}
			const hostilePlugin: Record<string, unknown> = {
				manifest: { id: 'breadcrumbs', name: 'Breadcrumbs', version: '4.23.0' },
			};
			Object.defineProperty(hostilePlugin, 'api', {
				enumerable: true,
				configurable: true,
				get(): never {
					throw new Error('hostile plugin getter: api');
				},
			});

			const variants: unknown[] = [
				installed('breadcrumbs', { api: {} }),
				breadcrumbsReady('3.9.0'),
				breadcrumbsReady('4.23.0', { get_neighbours: () => undefined }),
				breadcrumbsReady('4.23.0', { get_neighbours: () => undefined, fields: [] }),
				breadcrumbsReady('4.23.0', { fields: [], field_groups: [] }),
				hostilePlugin,
				breadcrumbsReady('4.23.0', hostileApi),
			];
			for (const plugin of variants) {
				const app = createConfiguredApp();
				pluginsOf(app).registerPlugin__('breadcrumbs', plugin);
				const matrix = new CapabilityMatrix(app);

				expect(() => matrix.evaluate()).not.toThrow();
				expect(matrix.stateOf('breadcrumbs')).toBe('enabled');
				expect(matrix.hasBreadcrumbsEdges()).toBe(false);
			}
		});

		it('keeps hasBreadcrumbsEdges false for a hostile global BCAPI without throwing', () => {
			const globals = globalThis as unknown as Record<string, unknown>;
			const previous = globals['BCAPI'];
			globals['BCAPI'] = {
				get get_neighbours(): never {
					throw new Error('hostile global BCAPI getter');
				},
			};
			try {
				const app = createConfiguredApp();
				pluginsOf(app).registerPlugin__('breadcrumbs', {
					manifest: { id: 'breadcrumbs', name: 'Breadcrumbs', version: '4.23.0' },
				});
				const matrix = new CapabilityMatrix(app);

				expect(() => matrix.evaluate()).not.toThrow();
				expect(matrix.stateOf('breadcrumbs')).toBe('enabled');
				expect(matrix.hasBreadcrumbsEdges()).toBe(false);
			} finally {
				if (previous === undefined) delete globals['BCAPI'];
				else globals['BCAPI'] = previous;
			}
		});
	});

	describe('smart connections deep probe', () => {
		/** A reachable similarity surface: env.smart_sources with a callable top_k. */
		const scReady = () => ({
			api: {},
			env: { smart_sources: { embeddings: { top_k: async () => [] } } },
		});

		it('stays enabled (not api-ready) when api is present but no smart_sources surface is reachable', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('smart-connections', installed('smart-connections', { api: {} }));
			const matrix = new CapabilityMatrix(app);

			expect(matrix.hasSmartSimilarity()).toBe(false);
			matrix.evaluate();

			expect(matrix.stateOf('smart-connections')).toBe('enabled');
			expect(matrix.hasSmartSimilarity()).toBe(false);
			expect(capabilityFeatureLabel('smart-connections')).toBe('semantic similarity');
		});

		it('stays enabled when smart_sources is reachable but no callable similarity function exists', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__(
				'smart-connections',
				installed('smart-connections', { api: {}, env: { smart_sources: {} } }),
			);
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.stateOf('smart-connections')).toBe('enabled');
			expect(matrix.hasSmartSimilarity()).toBe(false);
		});

		it('resolves api-ready when env.smart_sources exposes a callable top_k, absent loaded flag tolerated', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('smart-connections', installed('smart-connections', scReady()));
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.stateOf('smart-connections')).toBe('api-ready');
			expect(matrix.hasSmartSimilarity()).toBe(true);
		});

		it('resolves api-ready through a find_connections-shaped surface', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__(
				'smart-connections',
				installed('smart-connections', {
					api: {},
					env: { smart_sources: { find_connections: async () => [] } },
				}),
			);
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.stateOf('smart-connections')).toBe('api-ready');
			expect(matrix.hasSmartSimilarity()).toBe(true);
		});

		it('resolves api-ready through the window smart_env surface', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('smart-connections', installed('smart-connections', { api: {} }));
			const globals = window as unknown as Record<string, unknown>;
			globals['smart_env'] = { smart_sources: { embeddings: { top_k: async () => [] } } };
			try {
				const matrix = new CapabilityMatrix(app);
				matrix.evaluate();

				expect(matrix.stateOf('smart-connections')).toBe('api-ready');
				expect(matrix.hasSmartSimilarity()).toBe(true);
			} finally {
				delete globals['smart_env'];
			}
		});

		it('stays enabled when the environment reports loaded false', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__(
				'smart-connections',
				installed('smart-connections', {
					api: {},
					env: { loaded: false, smart_sources: { embeddings: { top_k: async () => [] } } },
				}),
			);
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();

			expect(matrix.stateOf('smart-connections')).toBe('enabled');
			expect(matrix.hasSmartSimilarity()).toBe(false);
		});

		it('still reaches api-ready via the window fallback when the env source is unloaded', () => {
		const globals = globalThis as unknown as Record<string, unknown>;
		const previous = globals['smart_env'];
		globals['smart_env'] = {
			loaded: true,
			smart_sources: { embeddings: { top_k: async () => [] } },
		};
		try {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__(
				'smart-connections',
				installed('smart-connections', {
					api: {},
					env: { loaded: false, smart_sources: { embeddings: { top_k: async () => [] } } },
				}),
			);
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();
			expect(matrix.stateOf('smart-connections')).toBe('api-ready');
			expect(matrix.hasSmartSimilarity()).toBe(true);
		} finally {
			if (previous === undefined) delete globals['smart_env'];
			else globals['smart_env'] = previous;
		}
	});

	it('completes evaluate() without a window global (non-window realm)', () => {
		const globals = globalThis as unknown as Record<string, unknown>;
		const previousWindow = globals['window'];
		const previousSmartEnv = globals['smart_env'];
		delete globals['smart_env'];
		try {
			delete globals['window'];
		} catch {
			// Non-configurable in this realm: the assertion below still holds
			// through the plugin-surface path when window cannot be removed.
		}
		try {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__(
				'smart-connections',
				installed('smart-connections', {
					api: {},
					env: { smart_sources: { embeddings: { top_k: async () => [] } } },
				}),
			);
			const matrix = new CapabilityMatrix(app);
			expect(() => matrix.evaluate()).not.toThrow();
			expect(matrix.stateOf('smart-connections')).toBe('api-ready');
		} finally {
			if ('window' in globals === false && previousWindow !== undefined) {
				globals['window'] = previousWindow;
			}
			if (previousSmartEnv !== undefined) globals['smart_env'] = previousSmartEnv;
		}
	});

	it('completes evaluate() when plugin surface getters throw', () => {
			const app = createConfiguredApp();
			const hostile: Record<string, unknown> = {
				manifest: { id: 'smart-connections', name: 'smart-connections', version: '1.0.0' },
			};
			for (const key of ['env', 'main', 'smart_sources', 'api']) {
				Object.defineProperty(hostile, key, {
					enumerable: true,
					configurable: true,
					get(): never {
						throw new Error(`hostile getter: ${key}`);
					},
				});
			}
			pluginsOf(app).registerPlugin__('smart-connections', hostile);
			const matrix = new CapabilityMatrix(app);

			expect(() => matrix.evaluate()).not.toThrow();
			expect(matrix.stateOf('smart-connections')).toBe('enabled');
			expect(matrix.hasSmartSimilarity()).toBe(false);
		});

		it('keeps absent and installed-only Smart Connections in their Phase 03 states', () => {
			const absent = new CapabilityMatrix(createConfiguredApp());
			absent.evaluate();
			expect(absent.stateOf('smart-connections')).toBe('missing');
			expect(absent.hasSmartSimilarity()).toBe(false);

			const app = createConfiguredApp();
			pluginsOf(app).manifests['smart-connections'] = {
				id: 'smart-connections',
				name: 'Smart Connections',
				version: '4.7.2',
			};
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();
			expect(matrix.stateOf('smart-connections')).toBe('installed');
			expect(matrix.hasSmartSimilarity()).toBe(false);
		});
	});
});
