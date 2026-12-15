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
	plugins: Record<string, { api?: unknown } | undefined>;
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

	constructor(app: App) {
		this.plugins = (app as unknown as { plugins: PluginsSurface }).plugins;
	}

	evaluate(): void {
		const { enabledPlugins, manifests, plugins } = this.plugins;
		for (const id of CAPABILITY_CANDIDATES) {
			const enabled = enabledPlugins.has(id);
			const hasManifest = manifests[id] !== undefined;
			const hasApi = plugins[id]?.api !== undefined;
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
