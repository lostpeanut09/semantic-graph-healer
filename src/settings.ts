import { App, Notice, PluginSettingTab, SettingDefinitionItem, Plugin, SecretComponent } from 'obsidian';
import { KeychainService } from './services/keychainService';
import type { RepairService } from './services/repairService';
import { IGNORE_MAX_PAIRS, canonicalizeEntries, parsePairs } from './core/repair/ignore';
import { canonicalizeLearnedWeights } from './core/repair/learning';

/** Mirrors the planner/schema tag-propagation defaults (this file stays off the planner import). */
const DEFAULT_TAG_EXCLUSIONS: readonly string[] = ['moc', 'index', 'dashboard'];
import {
	PluginSettings,
	DEFAULT_SETTINGS,
	AI_PROVIDERS,
	PROFILE_IDS,
	parseJsonSafe,
	settingsSchema,
} from './types';

export { DEFAULT_SETTINGS };

type SettingsSection = 'ai' | 'diagnostics' | 'thresholds' | 'repair' | 'profile';

interface SectionPatch {
	section: SettingsSection;
	values: Record<string, unknown>;
}

/**
 * The plugin-like surface the profile helpers write through (injected so tests and the
 * onboarding wiring drive the same code as the settings tab). `settings` is read for the
 * parse fallback and reassigned to the parsed persisted object after every save.
 */
export interface SettingsProfileDeps {
	settings?: PluginSettings;
	loadData(): Promise<unknown>;
	saveData(data: unknown): Promise<void>;
}

/** The three preset identities {@link applySettingsProfile} accepts (manual `custom` is not a preset). */
export type SettingsProfilePreset = 'balanced' | 'privacy' | 'performance';

const PROFILE_PRESETS: readonly SettingsProfilePreset[] = ['balanced', 'privacy', 'performance'];

/** Control keys whose manual edit diverges from the active preset (VIW-08 override tracking). */
const PROFILED_CONTROL_KEYS: ReadonlySet<string> = new Set([
	'ai-enabled',
	'ai-provider',
	'worker-threshold',
	'max-batch-size',
	'persist-index',
	'repair-tag-threshold',
	'repair-tag-exclusions',
]);

/**
 * Per-deps save tails: overlapping persist cycles are serialized so a second
 * cycle never merges over a snapshot taken before the first cycle saved
 * (which would silently resurrect the first edit). Keyed weakly by the deps
 * object, mirroring the learned-weight write chain in main.
 */
const persistTails = new WeakMap<object, Promise<void>>();

function enqueuePersist(deps: SettingsProfileDeps, run: () => Promise<void>): Promise<void> {
	const tail = persistTails.get(deps) ?? Promise.resolve();
	const next = tail.then(run, run);
	persistTails.set(deps, next.catch(() => undefined));
	return next;
}

/**
 * The one merge-on-write cycle every settings save goes through: re-read the raw data.json,
 * merge each section patch over its raw section, save ONCE, then re-parse so the in-memory
 * settings follow what was actually persisted (a concurrent Sync change to any other field
 * stays visible instead of being overwritten by the next save). Multi-section patches land
 * atomically in this single cycle — a save can never interleave half a profile apply.
 * Cycles for the same deps run strictly one at a time (see {@link enqueuePersist}).
 */
function persistSectionPatches(
	deps: SettingsProfileDeps,
	patches: SectionPatch[],
	fallback: PluginSettings,
): Promise<void> {
	return enqueuePersist(deps, async () => {
		const raw: unknown = await deps.loadData();
		const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
		const merged: Record<string, unknown> = { ...base };
		for (const patch of patches) {
			const rawSection = base[patch.section];
			const baseSection =
				rawSection && typeof rawSection === 'object' && !Array.isArray(rawSection)
					? (rawSection as Record<string, unknown>)
					: {};
			merged[patch.section] = { ...baseSection, ...patch.values };
		}
		await deps.saveData(merged);
		deps.settings = parseJsonSafe(merged, settingsSchema, fallback);
	});
}

/** The parse fallback with the patches applied, for the (near-impossible) parse-failure path. */
function settingsWithPatches(current: PluginSettings | undefined, patches: SectionPatch[]): PluginSettings {
	const next: PluginSettings = structuredClone(current ?? DEFAULT_SETTINGS);
	next.profile = next.profile ?? structuredClone(DEFAULT_SETTINGS.profile);
	const sections = next as unknown as Record<string, Record<string, unknown>>;
	for (const patch of patches) {
		const section = sections[patch.section];
		if (section) Object.assign(section, patch.values);
	}
	return next;
}

/**
 * VIW-08 preset matrix over existing leaves (RESEARCH Q4): balanced restores every matrix
 * leaf to its schema default; privacy guarantees only the AI kill-switch (enabled off,
 * provider disabled); performance changes only the two routing thresholds. Profile identity
 * (active + cleared overrides) rides along in the same atomic save. Secret references,
 * endpoint/model strings, ignored pairs, learned weights, the export folder, and the
 * onboarding flag are NEVER preset-written.
 */
function presetPatches(preset: SettingsProfilePreset): SectionPatch[] {
	const patches: SectionPatch[] = [];
	if (preset === 'balanced' || preset === 'privacy') {
		patches.push({ section: 'ai', values: { enabled: false, provider: 'disabled' } });
	}
	if (preset === 'balanced') {
		patches.push(
			{ section: 'thresholds', values: { workerThreshold: 2000, maxBatchSize: 500, persistIndex: true } },
			{
				section: 'repair',
				values: { tagPropagation: { threshold: 0.8, exclusions: [...DEFAULT_TAG_EXCLUSIONS] } },
			},
		);
	}
	if (preset === 'performance') {
		patches.push({ section: 'thresholds', values: { workerThreshold: 500, maxBatchSize: 1000 } });
	}
	patches.push({ section: 'profile', values: { active: preset, overrides: [] as string[] } });
	return patches;
}

/**
 * Applies a named profile atomically: every preset leaf plus the profile identity lands in
 * ONE load-merge-save-parse cycle, and overrides reset to []. An unknown preset writes
 * nothing. Exported for the onboarding wizard (profile choice step).
 */
export async function applySettingsProfile(deps: SettingsProfileDeps, preset: SettingsProfilePreset): Promise<void> {
	if (!PROFILE_PRESETS.includes(preset)) return;
	const patches = presetPatches(preset);
	await persistSectionPatches(deps, patches, settingsWithPatches(deps.settings, patches));
}

/** Persists only the onboarding-completion flag in one save. Exported for the wizard. */
export async function markOnboardingCompleted(deps: SettingsProfileDeps, value: boolean): Promise<void> {
	if (typeof value !== 'boolean') return;
	const patches: SectionPatch[] = [{ section: 'profile', values: { onboardingCompleted: value } }];
	await persistSectionPatches(deps, patches, settingsWithPatches(deps.settings, patches));
}

/**
 * Persists only the export-folder leaf in one save (idempotent for the already-stored
 * value). Path policy stays the export writer's job; this helper never sanitizes.
 */
export async function setProfileExportFolder(deps: SettingsProfileDeps, folder: string): Promise<void> {
	if (typeof folder !== 'string') return;
	const patches: SectionPatch[] = [{ section: 'profile', values: { exportFolder: folder } }];
	await persistSectionPatches(deps, patches, settingsWithPatches(deps.settings, patches));
}

/**
 * The onboarding wizard's finished close in ONE save: the preset leaves (when
 * a preset was chosen) plus the export folder and - on a first run - the
 * completion flag land atomically, so a failed save leaves settings untouched
 * rather than half-applied. A `'custom'` choice writes profile identity only
 * (folder/completion), never preset leaves.
 */
export async function applyOnboardingFinish(
	deps: SettingsProfileDeps,
	profile: SettingsProfilePreset | 'custom',
	exportFolder: string,
	markCompleted: boolean,
): Promise<void> {
	if (typeof exportFolder !== 'string') return;
	const profileValues: Record<string, unknown> = { exportFolder };
	if (markCompleted) profileValues.onboardingCompleted = true;
	let patches: SectionPatch[];
	if (profile === 'custom') {
		patches = [{ section: 'profile', values: profileValues }];
	} else {
		if (!PROFILE_PRESETS.includes(profile)) return;
		patches = presetPatches(profile);
		const profilePatch = patches.find((patch) => patch.section === 'profile');
		if (profilePatch !== undefined) Object.assign(profilePatch.values, profileValues);
	}
	await persistSectionPatches(deps, patches, settingsWithPatches(deps.settings, patches));
}

/**
 * Declarative settings tab (API 1.13+): the controls read and write plugin settings through
 * getControlValue/setControlValue, and each save merges into the raw data.json so unknown
 * top-level keys survive. Controls are grouped into sub-pages (VIW-06); every control key is
 * unchanged from the pre-re-scope flat layout, so stored locations round-trip exactly.
 */
export class SemanticGraphHealerSettingTab extends PluginSettingTab {
	declare plugin: Plugin;

	constructor(
		app: App,
		plugin: Plugin,
		private readonly keychain: KeychainService,
		private readonly now: () => number = () => Date.now(),
		private readonly onOpenOnboarding: (() => void) | null = null,
	) {
		super(app, plugin);
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				type: 'page',
				name: 'Profile',
				desc: 'Choose a preset bundle. Manual edits are recorded as overrides on a custom profile.',
				displayValue: () =>
					(this.plugin.settings as PluginSettings | undefined)?.profile?.active ?? 'balanced',
				items: [
					{
						name: 'Active profile',
						desc: 'Named preset bundle applied atomically to the profiled controls. Choosing a preset applies it immediately.',
						control: {
							type: 'dropdown',
							key: 'profile-active',
							options: {
								balanced: 'Balanced',
								privacy: 'Privacy',
								performance: 'Performance',
								custom: 'Custom',
							},
						},
					},
					{
						// VIW-16 manual re-open: the injected opener builds the same first-run
						// wizard; closing it never resets the completion flag (the opener's
						// persistence seam is firstRun-gated in main).
						name: 'Onboarding wizard',
						desc: 'Re-open the first-run wizard to review optional dependencies, the active profile and the export folder. Re-opening never resets your completion state.',
						render: (setting) => {
							setting.addButton((button) =>
								button
									.setButtonText('Open wizard')
									.onClick(() => {
										this.onOpenOnboarding?.();
									}),
							);
						},
					},
				],
			},
			{
				type: 'page',
				name: 'Analysis',
				desc: 'Detection and scoring defaults.',
				items: [
					{
						// Diagnostics leaves stay schema-only with no live consumer this phase (pinned
						// decision): a text row states that honestly instead of surfacing dead toggles.
						name: 'Automatic diagnostics',
						desc: 'Detection runs automatically when the dashboard opens, using the default score threshold. These values are managed automatically and have no separate controls.',
					},
				],
			},
			{
				type: 'page',
				name: 'Repair',
				desc: 'Repair suggestions, ignored pairs, learned weights, and tag propagation.',
				items: [
					{
						// REP-07: the permanent ignore list is synced settings, so the row only
						// reports its size and clears it through the same merge-on-write path.
						name: 'Ignored note pairs',
						desc: 'Note pairs excluded from repair suggestions. Stored in data.json and synced across devices.',
						render: (setting) => {
							const pairs = (this.plugin.settings as PluginSettings | undefined)?.repair.ignoredPairs ?? [];
							setting.setDesc(
								`${pairs.length} of ${IGNORE_MAX_PAIRS} ignored. Note pairs excluded from repair suggestions; stored in data.json and synced.`,
							);
							setting.addButton((button) =>
								button
									.setButtonText('Clear')
									.setDisabled(pairs.length === 0)
									.onClick(() => {
										void this.setControlValue('repair-ignored-pairs', []);
									}),
							);
						},
					},
					{
						// REP-12: learned weights are synced settings, so the row only
						// reports its size and resets through the same merge-on-write path.
						name: 'Learned suggestion weights',
						desc: 'Weights learned from accepted and ignored suggestions. Stored in data.json and synced across devices.',
						render: (setting) => {
							const weights = (this.plugin.settings as PluginSettings | undefined)?.repair.learnedWeights ?? {};
							const count = Object.keys(weights).length;
							setting.setDesc(
								`${count} learned weight${count === 1 ? '' : 's'} adjust suggestion ordering and the batch gate. Stored in data.json and synced.`,
							);
							setting.addButton((button) =>
								button
									.setButtonText('Reset')
									.setDisabled(count === 0)
									.onClick(() => {
										void this.resetLearnedWeights();
									}),
							);
						},
					},
					{
						// REP-09: the coverage threshold gates downward tag propagation at
						// plan time; persisted through the merge-on-write patch path.
						name: 'Tag propagation coverage threshold',
						desc: 'Minimum share of a parent note’s children already carrying a tag before it propagates to the rest (0.8 default).',
						control: {
							type: 'number',
							key: 'repair-tag-threshold',
						},
					},
					{
						// REP-09: exclusions match TAG VALUES by substring (never the
						// parent path/name); comma-separated, persisted the same way.
						name: 'Tag propagation exclusions',
						desc: 'Comma-separated tag substrings never propagated to children (moc, index, dashboard by default).',
						control: {
							type: 'text',
							key: 'repair-tag-exclusions',
						},
					},
				],
			},
			{
				type: 'page',
				name: 'AI & privacy',
				desc: 'AI provider connection and key storage.',
				items: [
					{
						name: 'Enable AI diagnostics',
						desc: 'Use local or remote AI to analyze semantic relationships',
						control: {
							type: 'toggle',
							key: 'ai-enabled',
						},
					},
					{
						name: 'AI Provider',
						desc: 'Choose how to connect to an AI model',
						control: {
							type: 'dropdown',
							key: 'ai-provider',
							options: {
								disabled: 'Disabled',
								ollama: 'Ollama',
								openai: 'OpenAI-compatible',
							},
						},
					},
					{
						name: 'AI Endpoint',
						desc: 'Server URL for AI API (e.g. http://localhost:11434)',
						control: {
							type: 'text',
							key: 'ai-endpoint',
						},
					},
					{
						name: 'AI Model',
						desc: 'Model identifier for the selected provider',
						control: {
							type: 'text',
							key: 'ai-model',
						},
					},
					{
						// D-12: text-only disclosure (SettingDefinitionEmpty) on the AI & privacy
						// page. No control key means no settings key is written, so nothing can be
						// stripped from data.json on load and the row always renders. The live
						// "Install X to enable Y" wording is the CapabilityMatrix.gate() Notice.
						name: 'Optional dependencies',
						desc: 'Datacore, Breadcrumbs, Smart Connections and ExcaliBrain extend diagnostics when installed. Missing dependencies never disable core features.',
					},
					{
						// D-09 / 1.13.2: the declarative secret control renders no input in Obsidian 1.15.1,
						// so the row mounts a masked SecretComponent instead. onChange yields the secret
						// NAME (never the value): settings persist that name and SecretStorage owns the
						// value. SettingDefinitionRender.render is @since 1.13.0.
						name: 'AI provider key',
						desc: 'Stored in your device keychain. The key name is saved in settings; the value never is.',
						render: (setting) => {
							const secret = new SecretComponent(this.app, setting.controlEl);
							secret
								.setValue(((this.plugin.settings as PluginSettings | undefined)?.ai.apiKeySecretId) ?? '')
								.onChange((value) => {
									void this.setControlValue('ai-secret', value ?? '');
								});
						},
					},
				],
			},
			{
				type: 'page',
				name: 'Performance',
				desc: 'Worker routing and batching.',
				items: [
					{
						// INF-11: the adaptive routing thresholds are user-tunable; 2000 / 500 / true are
						// the locked defaults (04-CONTEXT.md) and the routing module reads the same values.
						name: 'Worker threshold',
						desc: 'Note count at or above which analysis runs in the worker',
						control: {
							type: 'number',
							key: 'worker-threshold',
						},
					},
					{
						name: 'Max batch size',
						desc: 'Maximum notes per worker message during a pass',
						control: {
							type: 'number',
							key: 'max-batch-size',
						},
					},
					{
						name: 'Persist index',
						desc: 'Keep the analysis index in this device’s IndexedDB across reloads',
						control: {
							type: 'toggle',
							key: 'persist-index',
						},
					},
				],
			},
			{
				type: 'page',
				name: 'Data & export',
				desc: 'Where exports are written.',
				items: [
					{
						name: 'Export folder',
						desc: 'Folder exports are written to. Leave empty for the default plugin folder.',
						control: {
							type: 'folder',
							key: 'export-folder',
							placeholder: 'Semantic Graph Healer/exports',
						},
					},
				],
			},
		];
	}

	/**
	 * REP-12 reset (W-03-1): clears the learned-weights record in one
	 * merge-on-write, then records the reset in session history through the
	 * pinned path settings -> plugin.repairService -> SessionHistory. The
	 * optional chain covers the window before the repair pipeline is set up;
	 * the clear itself never depends on the service existing.
	 */
	private async resetLearnedWeights(): Promise<void> {
		await this.setControlValue('repair-learned-weights', {});
		(this.plugin as Plugin & { repairService?: RepairService }).repairService?.noteLearningReset(
			this.now(),
		);
	}

	override getControlValue(key: string): unknown {
		const s = this.plugin.settings as PluginSettings | undefined;
		if (!s) return undefined;
		switch (key) {
			case 'ai-enabled':
				return s.ai.enabled;
			case 'ai-provider':
				return s.ai.provider;
			case 'ai-endpoint':
				return s.ai.endpoint;
			case 'ai-model':
				return s.ai.model;
			case 'ai-secret':
				return s.ai.apiKeySecretId ?? '';
			case 'worker-threshold':
				return s.thresholds.workerThreshold;
			case 'max-batch-size':
				return s.thresholds.maxBatchSize;
			case 'persist-index':
				return s.thresholds.persistIndex;
			case 'repair-ignored-pairs':
				return s.repair.ignoredPairs;
			case 'repair-learned-weights':
				return s.repair.learnedWeights;
			case 'repair-tag-threshold':
				return s.repair.tagPropagation?.threshold ?? 0.8;
			case 'repair-tag-exclusions':
				return (s.repair.tagPropagation?.exclusions ?? DEFAULT_TAG_EXCLUSIONS).join(', ');
			case 'profile-active':
				return s.profile?.active ?? 'balanced';
			case 'export-folder':
				return s.profile?.exportFolder ?? '';
			default:
				return undefined;
		}
	}

	override async setControlValue(key: string, value: unknown): Promise<void> {
		const current = this.plugin.settings as PluginSettings | undefined;
		if (!current) return;
		// Copy before editing: `current` may alias `DEFAULT_SETTINGS`, which is shared and must
		// never be mutated in place.
		const next: PluginSettings = structuredClone(current);
		// A settings object parsed before the profile section existed still gets profile leaves.
		next.profile = next.profile ?? structuredClone(DEFAULT_SETTINGS.profile);
		// The section patch(es) this control changes: only these leaves are merged into the raw
		// data.json, so a concurrent Sync change to any other field is never clobbered.
		let patches: SectionPatch[] = [];
		switch (key) {
			case 'ai-enabled':
				if (typeof value !== 'boolean') return;
				next.ai.enabled = value;
				patches.push({ section: 'ai', values: { enabled: value } });
				break;
			case 'ai-provider': {
				if (typeof value !== 'string') return;
				const prov = AI_PROVIDERS.find((p) => p === value);
				if (!prov) return;
				next.ai.provider = prov;
				patches.push({ section: 'ai', values: { provider: prov } });
				break;
			}
			case 'ai-endpoint':
				if (typeof value !== 'string') return;
				next.ai.endpoint = value;
				patches.push({ section: 'ai', values: { endpoint: value } });
				break;
			case 'ai-model':
				if (typeof value !== 'string') return;
				next.ai.model = value;
				patches.push({ section: 'ai', values: { model: value } });
				break;
			case 'ai-secret': {
				// SecretComponent.onChange yields the secret NAME, never the value: persist the
				// reference only. SecretStorage owns the value, keyed by this name.
				if (typeof value !== 'string') return;
				const entered = value.trim();
				// An empty entry with no reference addresses no key: a stray empty onChange must
				// never touch a stored secret (the primary may be shared with other plugins).
				if (entered === '' && current.ai.apiKeySecretId === '') return;
				if (entered === '') {
					await this.keychain.clear(current.ai.apiKeySecretId);
					// Re-read after the clear: its accessor may have rewritten the settings object.
					next.ai = { ...(this.plugin.settings as PluginSettings).ai, apiKeySecretId: '' };
				} else {
					next.ai.apiKeySecretId = entered;
				}
				patches.push({ section: 'ai', values: { apiKeySecretId: next.ai.apiKeySecretId } });
				break;
			}
			case 'worker-threshold': {
				// T-04-15: a hand-edited data.json (or a bad control payload) must never reach the
				// scheduling math - only a finite, non-negative number is accepted, rounded.
				if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
				next.thresholds.workerThreshold = Math.round(value);
				patches.push({ section: 'thresholds', values: { workerThreshold: next.thresholds.workerThreshold } });
				break;
			}
			case 'max-batch-size': {
				if (typeof value !== 'number' || !Number.isFinite(value)) return;
				next.thresholds.maxBatchSize = Math.min(2000, Math.max(1, Math.round(value)));
				patches.push({ section: 'thresholds', values: { maxBatchSize: next.thresholds.maxBatchSize } });
				break;
			}
			case 'persist-index':
				if (typeof value !== 'boolean') return;
				next.thresholds.persistIndex = value;
				patches.push({ section: 'thresholds', values: { persistIndex: value } });
				break;
			case 'repair-ignored-pairs': {
				// The control hands back persisted or legacy shapes: one canonicalizer
				// validates, normalizes, stamps, dedupes, sorts and caps them.
				if (!Array.isArray(value)) return;
				const before = parsePairs(value).length;
				next.repair.ignoredPairs = canonicalizeEntries(value, IGNORE_MAX_PAIRS, this.now);
				const dropped = before - next.repair.ignoredPairs.length;
				// 07-CONTEXT: the oldest eviction is reported, never silent.
				if (dropped > 0) {
					new Notice(`Ignore list is full: dropped ${dropped} oldest pair(s)`);
				}
				patches.push({ section: 'repair', values: { ignoredPairs: next.repair.ignoredPairs } });
				break;
			}
			case 'repair-learned-weights': {
				// REP-12: the one write route for learned weights - canonicalize
				// (sparse, clamped, per-entry tolerant) and patch only this leaf
				// into the re-read raw data.json below, never a whole-object save.
				if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
				next.repair.learnedWeights = canonicalizeLearnedWeights(value);
				patches.push({ section: 'repair', values: { learnedWeights: next.repair.learnedWeights } });
				break;
			}
			case 'repair-tag-threshold': {
				// REP-09: only a finite coverage ratio is accepted, clamped into
				// [0, 1]; the sibling exclusions ride along so the leaf patch is whole.
				if (typeof value !== 'number' || !Number.isFinite(value)) return;
				const threshold = Math.min(1, Math.max(0, value));
				const exclusions = next.repair.tagPropagation?.exclusions ?? [...DEFAULT_TAG_EXCLUSIONS];
				next.repair.tagPropagation = { threshold, exclusions: [...exclusions] };
				patches.push({ section: 'repair', values: { tagPropagation: next.repair.tagPropagation } });
				break;
			}
			case 'repair-tag-exclusions': {
				// REP-09: the text control carries a comma-separated list; store the
				// canonical form (trimmed, lowercased, deduped, order preserved).
				if (typeof value !== 'string') return;
				const seen = new Set<string>();
				const exclusions: string[] = [];
				for (const part of value.split(',')) {
					const normalized = part.trim().toLowerCase();
					if (normalized.length === 0 || seen.has(normalized)) continue;
					seen.add(normalized);
					exclusions.push(normalized);
				}
				const threshold = next.repair.tagPropagation?.threshold ?? 0.8;
				next.repair.tagPropagation = { threshold, exclusions };
				patches.push({ section: 'repair', values: { tagPropagation: next.repair.tagPropagation } });
				break;
			}
			case 'profile-active': {
				if (typeof value !== 'string') return;
				const profileId = PROFILE_IDS.find((p) => p === value);
				if (!profileId) return;
				if (profileId === 'custom') {
					// Choosing Custom records identity only; preset leaves are untouched.
					next.profile.active = 'custom';
					patches.push({ section: 'profile', values: { active: 'custom' } });
					break;
				}
				// Choosing a preset applies it atomically (one load-merge-save-parse cycle).
				await applySettingsProfile(this.plugin as unknown as SettingsProfileDeps, profileId);
				return;
			}
			case 'export-folder':
				if (typeof value !== 'string') return;
				next.profile.exportFolder = value;
				patches.push({ section: 'profile', values: { exportFolder: value } });
				break;
			default:
				// An unhandled key must not rewrite data.json.
				return;
		}
		if (patches.length === 0) return;
		// VIW-08: a manual edit of a profiled control diverges from the active preset: record the
		// control key in profile.overrides (deduplicated) and flip active to 'custom' in the SAME
		// save. Non-profiled keys (secret, endpoint/model, ignore pairs, learned weights, export
		// folder, the profile dropdown itself) never trigger this.
		if (PROFILED_CONTROL_KEYS.has(key)) {
			const overrides = [...new Set([...(next.profile.overrides ?? []), key])];
			next.profile.active = 'custom';
			next.profile.overrides = overrides;
			patches.push({ section: 'profile', values: { active: 'custom', overrides } });
		}
		await persistSectionPatches(this.plugin as unknown as SettingsProfileDeps, patches, next);
	}
}
