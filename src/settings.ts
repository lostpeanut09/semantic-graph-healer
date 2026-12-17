import { App, Notice, PluginSettingTab, SettingDefinitionItem, Plugin, SecretComponent } from 'obsidian';
import { KeychainService } from './services/keychainService';
import type { RepairService } from './services/repairService';
import { IGNORE_MAX_PAIRS, canonicalizeEntries, parsePairs } from './core/repair/ignore';
import { canonicalizeLearnedWeights } from './core/repair/learning';

/** Mirrors the planner/schema tag-propagation defaults (this file stays off the planner import). */
const DEFAULT_TAG_EXCLUSIONS: readonly string[] = ['moc', 'index', 'dashboard'];

/** System-1 calibration warning: static always-rendered text (never toggle-conditional). */
const SYSTEM1_UNCALIBRATED_WARNING =
	'Uncalibrated decisions. Probabilities are not validated on your vault and may be wrong. Deterministic scoring remains authoritative.';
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

/**
 * Invokes the plugin's live AI-recomposition hook when the host provides
 * one. The read is guarded: strict plugin test doubles throw on unmocked
 * property access, and the seam is simply absent there.
 */
/** Bounds one AI timeout write into the pinned [3000, 60000] ms budget range. */
function clampTimeoutMs(value: number): number {
	return Math.min(60000, Math.max(3000, Math.round(value)));
}

function rebuildAiCompositionNow(plugin: Plugin): void {
	try {
		(plugin as Plugin & { rebuildAiComposition?: () => void }).rebuildAiComposition?.();
	} catch {
		// No live composition seam on this host double - nothing to rebuild.
	}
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
 * object - the plugin instance in production - so every writer in this module
 * and the keychain's fresh-read commit share one tail.
 */
const persistTails = new WeakMap<object, Promise<void>>();

/**
 * The one per-deps persist tail: every merge-on-write settings mutation for a
 * given deps object (the settings tab's section patches, the repair ignore
 * list, the learned weights, the keychain fallback record) queues here, so no
 * two read-modify-write cycles ever share a stale base. The deps object is the
 * plugin instance in production, which is what makes all writers share it.
 */
export function enqueuePersist(deps: SettingsProfileDeps, run: () => Promise<void>): Promise<void> {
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
		/**
		 * Dispatches the ignore-list invalidation on the repair bus: the dashboard
		 * projection memo re-reads the matcher on this event only, so every
		 * ignore-list mutation (the row action in main, this settings clear) must
		 * go through it.
		 */
		private readonly onIgnoreListChanged: (() => void) | null = null,
	) {
		super(app, plugin);
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				type: 'page',
				name: 'Profile',
				desc: 'Preset bundle; manual edits become custom-profile overrides.',
				displayValue: () =>
					(this.plugin.settings as PluginSettings | undefined)?.profile?.active ?? 'balanced',
				items: [
					{
						name: 'Active profile',
						desc: 'Preset bundle applied to the profiled controls; choosing applies it now.',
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
						desc: 'Re-open the first-run wizard (dependencies, profile, export folder). Completion state is kept.',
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
						desc: 'Detection auto-runs on dashboard open with the default threshold; no separate controls.',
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
						desc: 'Pairs excluded from repair suggestions. Stored in synced data.json.',
						render: (setting) => {
							const pairs = (this.plugin.settings as PluginSettings | undefined)?.repair.ignoredPairs ?? [];
							setting.setDesc(
								`${pairs.length} of ${IGNORE_MAX_PAIRS} ignored; stored in synced data.json.`,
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
						desc: 'Weights from accepted/ignored suggestions. Stored in synced data.json.',
						render: (setting) => {
							const weights = (this.plugin.settings as PluginSettings | undefined)?.repair.learnedWeights ?? {};
							const count = Object.keys(weights).length;
							setting.setDesc(
								`${count} learned weight${count === 1 ? '' : 's'} adjust ordering and the batch gate; stored in synced data.json.`,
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
						desc: 'Minimum share of children already carrying a tag before it propagates (0.8 default).',
						control: {
							type: 'number',
							key: 'repair-tag-threshold',
						},
					},
					{
						// REP-09: exclusions match TAG VALUES by substring (never the
						// parent path/name); comma-separated, persisted the same way.
						name: 'Tag propagation exclusions',
						desc: 'Comma-separated tag substrings never propagated (default: moc, index, dashboard).',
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
						desc: 'Datacore, Breadcrumbs, Smart Connections, ExcaliBrain: optional diagnostics extensions; core never requires them. Smart Connections similarity is detection-only this release (its readiness probe reports state; no similarity import is consumed yet).',
					},
					{
						// D-09 / 1.13.2: the declarative secret control renders no input in Obsidian 1.15.1,
						// so the row mounts a masked SecretComponent instead. onChange yields the secret
						// NAME (never the value): settings persist that name and SecretStorage owns the
						// value. SettingDefinitionRender.render is @since 1.13.0.
						name: 'AI provider key',
						desc: 'Key name saved in settings; value stays in your device keychain.',
						render: (setting) => {
							const secret = new SecretComponent(this.app, setting.controlEl);
							secret
								.setValue(((this.plugin.settings as PluginSettings | undefined)?.ai.apiKeySecretId) ?? '')
								.onChange((value) => {
									void this.setControlValue('ai-secret', value ?? '');
								});
						},
					},
					{
						name: 'Secondary endpoint',
						desc: 'Secondary tribunal endpoint in the same provider family; leave empty to stay single-model.',
						control: {
							type: 'text',
							key: 'ai-secondary-endpoint',
						},
					},
					{
						name: 'Secondary model',
						desc: 'Model identifier for the secondary tribunal endpoint.',
						control: {
							type: 'text',
							key: 'ai-secondary-model',
						},
					},
					{
						// Mirrors the primary secret row: the stored value is the secret NAME
						// only. An empty secondary reference reuses the primary provider key.
						name: 'Secondary AI provider key',
						desc: 'Key name saved in settings; value stays in your device keychain. Leave empty to reuse the primary provider key.',
						render: (setting) => {
							const secret = new SecretComponent(this.app, setting.controlEl);
							secret
								.setValue(
									((this.plugin.settings as PluginSettings | undefined)?.ai
										.secondaryApiKeySecretId) ?? '',
								)
								.onChange((value) => {
									void this.setControlValue('ai-secondary-secret', value ?? '');
								});
						},
					},
					{
						name: 'Primary timeout',
						desc: 'Total budget in milliseconds for a primary provider request.',
						control: {
							type: 'number',
							key: 'ai-primary-timeout',
						},
					},
					{
						name: 'Secondary timeout',
						desc: 'Total budget in milliseconds for a secondary provider request.',
						control: {
							type: 'number',
							key: 'ai-secondary-timeout',
						},
					},
					{
						name: 'Validator timeout',
						desc: 'Total budget in milliseconds for a repair validator request.',
						control: {
							type: 'number',
							key: 'ai-validator-timeout',
						},
					},
					{
						name: 'Embedding route',
						desc: 'Where embeddings come from: your provider, a local in-plugin path, or the pinned CDN (opt-in only).',
						control: {
							type: 'dropdown',
							key: 'ai-embedding-route',
							options: {
								provider: 'Provider',
								'in-plugin-path': 'In-plugin path',
								'in-plugin-cdn': 'In-plugin CDN',
							},
						},
					},
					{
						name: 'In-plugin embeddings',
						desc: 'Load embeddings inside the plugin instead of via your provider.',
						control: {
							type: 'toggle',
							key: 'ai-in-plugin-embeddings',
						},
					},
					{
						name: 'In-plugin embeddings path',
						desc: 'Folder containing transformers.js for the in-plugin path route.',
						control: {
							type: 'text',
							key: 'ai-in-plugin-path',
						},
					},
					{
						name: 'Strict model output filter',
						desc: 'Drop model output that does not match the expected shape.',
						control: {
							type: 'toggle',
							key: 'ai-strict-output-filter',
						},
					},
					{
						name: 'System-1 decisions',
						desc: SYSTEM1_UNCALIBRATED_WARNING,
						control: {
							type: 'toggle',
							key: 'ai-system1-enabled',
						},
					},
					{
						// Text-only disclosure row: static text with no control key, rendered
						// always regardless of the System-1 toggle state above.
						name: 'System-1 calibration',
						desc: SYSTEM1_UNCALIBRATED_WARNING,
					},
					{
						name: 'System-1 status',
						desc: 'Reserved for later automation wiring: enabling System-1 builds the advisory route, but no scoring consumer reads its decisions yet.',
					},
					{
						name: 'System-1 endpoint',
						desc: 'Jev-compatible API endpoint for System-1 decisions (any address you enter; locality is not enforced).',
						control: {
							type: 'text',
							key: 'ai-system1-endpoint',
						},
					},
					{
						name: 'System-1 timeout',
						desc: 'Total budget in milliseconds for a System-1 request.',
						control: {
							type: 'number',
							key: 'ai-system1-timeout',
						},
					},
					{
						// Text-only egress disclosure: no control key means no settings write.
						name: 'Network use',
						desc: 'Prompts and bounded note excerpts go only to the endpoint you entered (Ollama, LocalAI, or OpenAI-compatible, localhost by default). Cloud endpoints receive the same only when you explicitly configure one. The in-plugin CDN route, only when enabled, fetches the pinned transformers.js build (SHA-256 verified before execution) from jsDelivr, its WebAssembly runtime from the same jsDelivr package, and model weights for the configured model id from the Hugging Face hub. System-1 calls go only to the endpoint you entered for System-1 (no locality is enforced). Nothing leaves this device when no provider is configured.',
					},
					{
						name: 'Token counts',
						desc: 'Tribunal token counts are logged per request. No currency conversion is applied.',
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
						desc: 'Notes at/above which analysis runs in the worker',
						control: {
							type: 'number',
							key: 'worker-threshold',
						},
					},
					{
						name: 'Max batch size',
						desc: 'Max notes per worker message during a pass',
						control: {
							type: 'number',
							key: 'max-batch-size',
						},
					},
					{
						name: 'Persist index',
						desc: 'Keep the index in device IndexedDB across reloads',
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
						desc: 'Export folder; empty uses the default plugin folder.',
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
			case 'ai-secondary-endpoint':
				return s.ai.secondaryEndpoint ?? '';
			case 'ai-secondary-model':
				return s.ai.secondaryModel ?? '';
			case 'ai-secondary-secret':
				return s.ai.secondaryApiKeySecretId ?? '';
			case 'ai-primary-timeout':
				return s.ai.primaryTimeoutMs;
			case 'ai-secondary-timeout':
				return s.ai.secondaryTimeoutMs;
			case 'ai-validator-timeout':
				return s.ai.validatorTimeoutMs;
			case 'ai-embedding-route':
				return s.ai.embeddingRoute ?? 'provider';
			case 'ai-in-plugin-embeddings':
				return s.ai.inPluginEmbeddingsEnabled;
			case 'ai-in-plugin-path':
				return s.ai.inPluginEmbeddingsPath ?? '';
			case 'ai-strict-output-filter':
				return s.ai.strictOutputFilterEnabled;
			case 'ai-system1-enabled':
				return s.ai.system1Enabled;
			case 'ai-system1-endpoint':
				return s.ai.system1Endpoint ?? '';
			case 'ai-system1-timeout':
				return s.ai.system1TimeoutMs;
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
			case 'ai-secondary-secret': {
				// Mirrors the primary secret control: persist the reference only, never the
				// value. Clearing drops only the secondary fallback record; an empty
				// reference is the documented reuse-primary state.
				if (typeof value !== 'string') return;
				const entered = value.trim();
				if (entered === '' && current.ai.secondaryApiKeySecretId === '') return;
				if (entered === '') {
					await this.keychain.clear(current.ai.secondaryApiKeySecretId);
					// Re-read after the clear: its accessor may have rewritten the settings object.
					next.ai = {
						...(this.plugin.settings as PluginSettings).ai,
						secondaryApiKeySecretId: '',
					};
				} else {
					next.ai.secondaryApiKeySecretId = entered;
				}
				patches.push({ section: 'ai', values: { secondaryApiKeySecretId: next.ai.secondaryApiKeySecretId } });
				break;
			}
			case 'ai-secondary-endpoint':
				if (typeof value !== 'string') return;
				next.ai.secondaryEndpoint = value;
				patches.push({ section: 'ai', values: { secondaryEndpoint: value } });
				break;
			case 'ai-secondary-model':
				if (typeof value !== 'string') return;
				next.ai.secondaryModel = value;
				patches.push({ section: 'ai', values: { secondaryModel: value } });
				break;
			case 'ai-primary-timeout': {
				// Bounded at write into the pinned budget range (and clamped
				// again at composition / parse).
				if (typeof value !== 'number' || !Number.isFinite(value)) return;
				next.ai.primaryTimeoutMs = clampTimeoutMs(value);
				patches.push({ section: 'ai', values: { primaryTimeoutMs: next.ai.primaryTimeoutMs } });
				break;
			}
			case 'ai-secondary-timeout': {
				if (typeof value !== 'number' || !Number.isFinite(value)) return;
				next.ai.secondaryTimeoutMs = clampTimeoutMs(value);
				patches.push({ section: 'ai', values: { secondaryTimeoutMs: next.ai.secondaryTimeoutMs } });
				break;
			}
			case 'ai-validator-timeout': {
				if (typeof value !== 'number' || !Number.isFinite(value)) return;
				next.ai.validatorTimeoutMs = clampTimeoutMs(value);
				patches.push({ section: 'ai', values: { validatorTimeoutMs: next.ai.validatorTimeoutMs } });
				break;
			}
			case 'ai-embedding-route': {
				if (value !== 'provider' && value !== 'in-plugin-path' && value !== 'in-plugin-cdn') return;
				next.ai.embeddingRoute = value;
				patches.push({ section: 'ai', values: { embeddingRoute: value } });
				break;
			}
			case 'ai-in-plugin-embeddings':
				if (typeof value !== 'boolean') return;
				next.ai.inPluginEmbeddingsEnabled = value;
				patches.push({ section: 'ai', values: { inPluginEmbeddingsEnabled: value } });
				break;
			case 'ai-in-plugin-path':
				if (typeof value !== 'string') return;
				next.ai.inPluginEmbeddingsPath = value;
				patches.push({ section: 'ai', values: { inPluginEmbeddingsPath: value } });
				break;
			case 'ai-strict-output-filter':
				if (typeof value !== 'boolean') return;
				next.ai.strictOutputFilterEnabled = value;
				patches.push({ section: 'ai', values: { strictOutputFilterEnabled: value } });
				break;
			case 'ai-system1-enabled':
				if (typeof value !== 'boolean') return;
				next.ai.system1Enabled = value;
				patches.push({ section: 'ai', values: { system1Enabled: value } });
				break;
			case 'ai-system1-endpoint':
				if (typeof value !== 'string') return;
				next.ai.system1Endpoint = value;
				patches.push({ section: 'ai', values: { system1Endpoint: value } });
				break;
			case 'ai-system1-timeout': {
				if (typeof value !== 'number' || !Number.isFinite(value)) return;
				next.ai.system1TimeoutMs = clampTimeoutMs(value);
				patches.push({ section: 'ai', values: { system1TimeoutMs: next.ai.system1TimeoutMs } });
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
					new Notice(`Ignore list full: dropped ${dropped} pair(s)`);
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
				// Presets flip AI leaves (privacy/balanced kill-switch): rebuild now.
				rebuildAiCompositionNow(this.plugin);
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
		// The dashboard projection memo is invalidated only by this event: a
		// settings clear must reach an open dashboard exactly like the row action.
		if (key === 'repair-ignored-pairs') {
			this.onIgnoreListChanged?.();
		}
		// AI leaves feed the live composition (ports, tribunal, validators,
		// embed split, System-1): rebuild it now so a save - above all the
		// kill-switch off - takes effect this session, not at next reload.
		if (key.startsWith('ai-')) {
			rebuildAiCompositionNow(this.plugin);
		}
	}
}
