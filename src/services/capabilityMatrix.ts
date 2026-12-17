import { Notice } from 'obsidian';
import type { App } from 'obsidian';

/** D-11: the four reachable states for an optional dependency. */
export type CapabilityState = 'installed' | 'enabled' | 'api-ready' | 'missing';

/** One optional dependency's id and its last evaluated {@link CapabilityState}. */
export interface CapabilityRecord {
	id: string;
	state: CapabilityState;
}

/** The optional dependencies the matrix tracks, in display order (D-11). */
export const CAPABILITY_CANDIDATES = ['datacore', 'breadcrumbs', 'smart-connections', 'excalibrain'] as const;

/** Human-facing name of each optional dependency, used in the D-12 Notice. */
const DISPLAY_NAMES: Record<string, string> = {
	datacore: 'Datacore',
	breadcrumbs: 'Breadcrumbs',
	'smart-connections': 'Smart Connections',
	excalibrain: 'ExcaliBrain',
};

/** The feature each dependency would unlock: the static text Phase 9's disclosure consumes. */
const FEATURE_LABELS: Record<string, string> = {
	datacore: 'advanced queries',
	breadcrumbs: 'hierarchy view',
	'smart-connections': 'semantic similarity',
	excalibrain: 'ontology view',
};

/** Human-facing name of an optional dependency; unknown ids render verbatim. */
export function capabilityDisplayName(id: string): string {
	return DISPLAY_NAMES[id] ?? id;
}

/** The feature an optional dependency would unlock; unknown ids render verbatim. */
export function capabilityFeatureLabel(id: string): string {
	return FEATURE_LABELS[id] ?? id;
}

/**
 * D-11 / 03-RESEARCH Pitfall P7: `App.plugins`, `enabledPlugins`, `manifests` and `plugins` are
 * `@unofficial` obsidian-typings augmentations — the public `obsidian.d.ts` has no `App.plugins`.
 * One local structural surface, one cast in the constructor, one place to audit.
 */
interface PluginsSurface {
	enabledPlugins: Set<string>;
	manifests: Record<string, { id?: string; name?: string; version?: string }>;
	plugins: Record<
		string,
		{
			api?: unknown;
			env?: unknown;
			main?: unknown;
			instance?: unknown;
			smart_sources?: unknown;
		} | undefined
	>;
}

/** The one candidate whose readiness signal is deepened by the guarded probe below. */
const SMART_CONNECTIONS_ID = 'smart-connections';

/** Datacore's candidate id and the only manifest line the project has tested (0.1.29). */
const DATACORE_ID = 'datacore';
const DATACORE_VERSION_LINE = /^0\.1(\.|$)/;

/** Breadcrumbs' candidate id and the moved repository line the project has tested (4.23.0). */
const BREADCRUMBS_ID = 'breadcrumbs';
const BREADCRUMBS_VERSION_LINE = /^4\./;

/**
 * One guarded structural read: a hostile getter, a non-object container, or
 * any other throw reads as absent (`undefined`) — never an exception. Every
 * Smart Connections probe access goes through here (each in its own try/catch).
 */
function safeGet(value: unknown, key: string): unknown {
	try {
		if (
			(typeof value === 'object' && value !== null) ||
			typeof value === 'function'
		) {
			return (value as Record<string, unknown>)[key];
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/** Whether a probed value is a reachable container (object or function, never null). */
function isReachable(value: unknown): boolean {
	return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/**
 * The Breadcrumbs deep probe (detect-only, T-12-14): readiness requires the
 * moved michaelpporter line's 4.x manifest plus a reachable BCAPI surface
 * (`plugin.api`, or the guarded `globalThis.BCAPI` fallback) carrying a
 * callable `get_neighbours` and reachable `fields`/`field_groups` containers.
 * Every access goes through {@link safeGet}, so a 3.x, foreign, disabled or
 * hostile shape reads as unavailable - never api-ready and never a throw.
 */
function probeBreadcrumbs(plugin: unknown, manifest: unknown): boolean {
	const version = safeGet(manifest, 'version');
	if (typeof version !== 'string' || !BREADCRUMBS_VERSION_LINE.test(version)) return false;
	let api = safeGet(plugin, 'api');
	if (!isReachable(api)) api = safeGet(globalThis, 'BCAPI');
	if (!isReachable(api)) return false;
	if (typeof safeGet(api, 'get_neighbours') !== 'function') return false;
	return isReachable(safeGet(api, 'fields')) && isReachable(safeGet(api, 'field_groups'));
}

/**
 * Whether a container carries a callable similarity function among the
 * known shapes: `embeddings.top_k`, `top_k`, `find_connections`, or `search`.
 */
function hasCallableSimilarity(container: unknown): boolean {
	if (!isReachable(container)) return false;
	if (typeof safeGet(container, 'find_connections') === 'function') return true;
	if (typeof safeGet(container, 'search') === 'function') return true;
	if (typeof safeGet(container, 'top_k') === 'function') return true;
	return typeof safeGet(safeGet(container, 'embeddings'), 'top_k') === 'function';
}

/**
 * The Smart Connections deep probe (detect-only): readiness requires a
 * reachable `smart_sources` surface via a known structural path — the
 * plugin's `env`, `main`, `instance`, or direct surface, or the global
 * `smart_env` surface — plus a callable similarity function on it.
 * Readiness is evaluated PER SOURCE GROUP: an unloaded (`loaded:false`)
 * group is skipped, but never vetoes a different group that qualifies
 * (the window fallback must still count when `env` is not ready); an
 * absent loaded flag is tolerated. The global is read via `globalThis`
 * inside the guarded helper, so a non-window realm (worker/test manifold
 * without jsdom globals) cannot leak a ReferenceError out of the probe.
 * Every access is containment-guarded, so any miss, skew, or hostile
 * getter reads as unavailable and can never throw out of startup
 * evaluation.
 */
function probeSmartSimilarity(plugin: unknown): boolean {
	const env = safeGet(plugin, 'env');
	const main = safeGet(plugin, 'main');
	const instance = safeGet(plugin, 'instance');
	const windowSmartEnv = safeGet(globalThis, 'smart_env');

	const groups: Array<{ root: unknown; candidates: unknown[] }> = [
		{ root: env, candidates: [safeGet(env, 'smart_sources'), env] },
		{ root: main, candidates: [safeGet(main, 'smart_sources'), main] },
		{ root: plugin, candidates: [safeGet(plugin, 'smart_sources'), plugin] },
		{ root: instance, candidates: [safeGet(instance, 'smart_sources'), instance] },
		{ root: windowSmartEnv, candidates: [safeGet(windowSmartEnv, 'smart_sources'), windowSmartEnv] },
	];
	for (const group of groups) {
		if (safeGet(group.root, 'loaded') === false) continue;
		for (const candidate of group.candidates) {
			if (!isReachable(candidate)) continue;
			if (safeGet(candidate, 'loaded') === false) continue;
			if (hasCallableSimilarity(candidate)) return true;
		}
	}
	return false;
}

/**
 * The Datacore deep probe (detect-only, T-12-10): readiness requires a
 * manifest version on the tested 0.1 line (pinned 0.1.29) plus a reachable
 * `plugin.api` carrying callable `tryQuery` and `page`. Every access goes
 * through {@link safeGet}, so an empty/foreign api, a hostile getter or any
 * throw reads as unavailable - never api-ready and never an exception.
 */
function probeDatacore(plugin: unknown, manifest: unknown): boolean {
	const version = safeGet(manifest, 'version');
	if (typeof version !== 'string' || !DATACORE_VERSION_LINE.test(version)) return false;
	const api = safeGet(plugin, 'api');
	if (!isReachable(api)) return false;
	return typeof safeGet(api, 'tryQuery') === 'function' && typeof safeGet(api, 'page') === 'function';
}

function label(id: string): string {
	return capabilityDisplayName(id);
}

/**
 * Reads three independent registry signals after layout-ready (D-11, T-03-12): a stale
 * collection alone cannot flip a verdict. Evaluated in `workspace.onLayoutReady` by `main.ts`
 * because plugin load order at `onload` is non-deterministic. Core is never gated (INT-02).
 */
export class CapabilityMatrix {
	private readonly plugins: PluginsSurface;
	private readonly states = new Map<string, CapabilityState>(
		CAPABILITY_CANDIDATES.map((id): [string, CapabilityState] => [id, 'missing']),
	);
	/** Stored deep-probe result for Smart Connections similarity; false until evaluated. */
	private smartSimilarity = false;
	/** Stored deep-probe result for the Datacore enrichment surface; false until evaluated. */
	private datacoreEnrichment = false;
	/** Stored deep-probe result for the Breadcrumbs edge surface; false until evaluated. */
	private breadcrumbsEdges = false;

	constructor(app: App) {
		this.plugins = (app as unknown as { plugins: PluginsSurface }).plugins;
	}

	evaluate(): void {
		const { enabledPlugins, manifests, plugins } = this.plugins;
		for (const id of CAPABILITY_CANDIDATES) {
			const enabled = enabledPlugins.has(id);
			const hasManifest = manifests[id] !== undefined;
			let hasApi: boolean;
			if (id === SMART_CONNECTIONS_ID) {
				// 'smart-connections' replaces the bare api-presence signal with the
				// deep surface probe; every other candidate keeps the three-signal rule.
				const smartReady = probeSmartSimilarity(safeGet(plugins, id));
				hasApi = smartReady;
				this.smartSimilarity = smartReady && hasManifest && enabled;
			} else if (id === DATACORE_ID) {
				// Datacore requires the tested 0.1 line plus callable tryQuery/page on a
				// reachable api; an empty or foreign api never counts as readiness.
				const datacoreReady = probeDatacore(safeGet(plugins, id), manifests[id]);
				hasApi = datacoreReady;
				this.datacoreEnrichment = datacoreReady && hasManifest && enabled;
			} else if (id === BREADCRUMBS_ID) {
				// Breadcrumbs requires the moved 4.x line plus the BCAPI edge surface
				// (callable get_neighbours, reachable fields/field_groups).
				const breadcrumbsReady = probeBreadcrumbs(safeGet(plugins, id), manifests[id]);
				hasApi = breadcrumbsReady;
				this.breadcrumbsEdges = breadcrumbsReady && hasManifest && enabled;
			} else {
				hasApi = plugins[id]?.api !== undefined;
			}
			let state: CapabilityState;
			if (hasManifest && enabled && hasApi) {
				state = 'api-ready';
			} else if (enabled) {
				state = 'enabled';
			} else if (hasManifest) {
				state = 'installed';
			} else {
				state = 'missing';
			}
			this.states.set(id, state);
		}
	}

	stateOf(id: string): CapabilityState {
		return this.states.get(id) ?? 'missing';
	}

	/**
	 * Whether the last evaluation found a reachable Smart Connections
	 * similarity surface (read-only; evaluated at layout-ready, never on the
	 * analysis hot path). False before the first evaluation and on any miss.
	 */
	hasSmartSimilarity(): boolean {
		return this.smartSimilarity;
	}

	/**
	 * Whether the last evaluation found a usable Datacore enrichment surface
	 * (0.1-line manifest plus callable tryQuery/page). Read-only, evaluated at
	 * layout-ready, never on the analysis hot path; false before evaluation and
	 * on any miss.
	 */
	hasDatacoreEnrichment(): boolean {
		return this.datacoreEnrichment;
	}

	/**
	 * Whether the last evaluation found a usable Breadcrumbs 4.x edge surface
	 * (4.x manifest plus callable get_neighbours and reachable fields/field_groups).
	 * Read-only, evaluated at layout-ready, never on the analysis hot path; false
	 * before evaluation and on any miss.
	 */
	hasBreadcrumbsEdges(): boolean {
		return this.breadcrumbsEdges;
	}

	/**
	 * The single guarded accessor for an ecosystem plugin object: later adapter
	 * wiring reads through here instead of casting `App.plugins` outside this
	 * module. A hostile registry getter reads as absent, never a throw.
	 */
	pluginFor(id: string): unknown {
		return safeGet(safeGet(this.plugins, 'plugins'), id);
	}

	isMissing(id: string): boolean {
		return this.stateOf(id) === 'missing';
	}

	records(): readonly CapabilityRecord[] {
		return CAPABILITY_CANDIDATES.map((id) => ({ id, state: this.stateOf(id) }));
	}

	missingIds(): readonly string[] {
		return CAPABILITY_CANDIDATES.filter((id) => this.isMissing(id));
	}

	missingLabels(): string[] {
		return this.missingIds().map((id) => `Install ${id} to enable ${FEATURE_LABELS[id] ?? id}`);
	}

	/**
	 * One-line diagnostics text for the ungated command Notice: ready/total counts, then the
	 * install hint for each missing dependency. Sentence case throughout (QUA-06).
	 */
	summary(): string {
		const records = this.records();
		const ready = records.filter((record) => record.state === 'api-ready').length;
		const line = `${ready}/${records.length} optional dependencies ready`;
		const missing = this.missingLabels();
		return missing.length > 0 ? `${line}. ${missing.join('. ')}` : line;
	}

	/**
	 * D-12's user-visible surface: a gated command invoked without its dependency gets a Notice
	 * naming the dependency and the feature it enables — never a silent no-op (INF-12).
	 *
	 * Tier placement (deliberate, recorded for the next phase): the Architectural Responsibility
	 * Map assigns the gated-command Notice to the UI tier PRIMARILY (`commands.ts` asks the matrix,
	 * then `new Notice`) with the API tier as secondary. This phase uses the secondary placement
	 * inside `capabilityMatrix.ts` because no gated production command exists yet: INT-02 keeps
	 * core ungated and full adapter gating ships in Phase 12, so the first real caller is a
	 * Phase 5/12 gated command. When that lands, move the Notice up into the commands layer.
	 */
	gate(id: string, featureLabel: string): boolean {
		switch (this.stateOf(id)) {
			case 'api-ready':
				return true;
			case 'missing':
				new Notice(`Install ${label(id)} to enable ${featureLabel}`);
				break;
			case 'installed':
				new Notice(`Enable ${label(id)} to use ${featureLabel}`);
				break;
			case 'enabled':
				new Notice(`Update ${label(id)} to use ${featureLabel}`);
				break;
		}
		return false;
	}
}
