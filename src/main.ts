import {
	FileSystemAdapter,
	Notice,
	Platform,
	Plugin,
	TFile,
	normalizePath,
	parseLinktext,
	requestUrl,
	type DataAdapter,
	type EventRef,
} from 'obsidian';
import { createAutomationApi, type HealerAutomationApi } from './automation/api';
import { buildExportAnalysisJsonCommand, buildRunAnalysisCommand } from './automation/commands';
import { writeAutomationJson, type OutputWriteResult } from './automation/outputWrite';
import { createSghUriHandler } from './automation/uri';
import { MetadataCacheOracle } from './adapters/metadataCacheOracle';
import { NativeCanvasSource } from './adapters/nativeCanvasSource';
import { linktextPath, resolveLinkpath } from './adapters/linkPaths';
import { NativeMetadataSource } from './adapters/nativeMetadataSource';
import {
	buildApplyAllCommand,
	buildCommands,
	buildDetectionCommand,
	buildOpen3dCommand,
	buildRepairCommand,
	buildSemanticLinkCommand,
} from './commands';
import {
	INDEX_PROGRESS_EVENT,
	INDEX_STATE_EVENT,
	shouldNotifyWorkerMode,
	type IndexProgress,
	type IndexState,
} from './core/index/indexState';
import { InlineGraphRunner } from './core/index/inlineGraphRunner';
import { routeGraphRunner } from './core/index/thresholds';
import { VaultIndexService } from './core/index/vaultIndexService';
import type { AnalysisReport } from './core/analysis/types';
import type { MocSuggestion } from './core/analysis/moc';
import type { DetectionReport, Finding, Suggestion, SuggestionKind } from './core/detection/types';
import { compareCodeUnits } from './core/detection/id';
import { DEFAULT_REPAIR_CONSTANTS } from './core/repair/constants';
import { RepairExecutor } from './core/repair/executor';
import { IGNORE_MAX_PAIRS, canonicalizeEntries, isIgnored, mergePairs, normalizePair } from './core/repair/ignore';
import {
	adjust,
	canonicalizeLearnedWeights,
	type LearningDirection,
} from './core/repair/learning';
import {
	applyBodyLinkEdit,
	applyBodyLinkRemove,
	applyFrontmatterLinkEdit,
	applyFrontmatterLinkInsert,
	applyFrontmatterLinkRemove,
	applyFrontmatterTagInsert,
	applyFrontmatterValueRewrite,
} from './core/repair/linkEdit';
import {
	DEFAULT_TAG_PROPAGATION,
	planForSuggestion,
	REPAIR_PLANNERS,
} from './core/repair/planner';
import type { MetadataOracle } from './core/repair/tripleRelink';
import {
	appendManagedLink,
	type BatchReport,
	type MementoPort,
	type RepairPlan,
	type RepairStep,
	type RepairVault,
} from './core/repair/repairPlan';
import { openIndexDb, vaultDbName, type IndexStore } from './infra/indexedDbIndex';
import { LruCache } from './infra/lruCache';
import { MementoStore, openRepairDb, repairDbName } from './infra/mementoStore';
import { SerialQueue } from './infra/serialQueue';
import { WorkerGraphRunner } from './infra/workerGraphRunner';
import { WorkerHost } from './infra/workerHost';
import { CircuitBreaker } from './integrations/breaker';
import {
	createBreadcrumbsAdapter,
	readBreadcrumbsFieldGroups,
	type BreadcrumbsAdapter,
} from './integrations/breadcrumbs';
import {
	createCompositeMetadataSource,
	type CompositeMetadataSource,
} from './integrations/compositeSource';
import { createDatacoreAdapter, type DatacoreAdapter } from './integrations/datacore';
import type { HiddenVaultReader, IntegrationName } from './integrations/ports';
import {
	createSmartConnectionsAdapter,
	SMART_ENV_DIR,
	type SmartConnectionsAdapter,
} from './integrations/smartConnections';
import { toGraphError } from './model/errors';
import { mergeEdges, type TypedEdge } from './model/graph';
import type { NoteFacts } from './model/noteFacts';
import type { GraphRunner } from './ports/graphEngine';
import { CapabilityMatrix, capabilityDisplayName, capabilityFeatureLabel } from './services/capabilityMatrix';
import {
	ANALYSIS_REPORT_EVENT,
	DETECTION_REPORT_EVENT,
	DetectionService,
} from './services/detectionService';
import { KeychainService, migrateApiKeyToKeychain, sanitizeApiKeySecretId } from './services/keychainService';
import { createPluginLogger, type HealerLogger } from './services/logger';
import {
	BATCH_PROGRESS_EVENT,
	InMemoryMemento,
	REPAIR_REPORT_EVENT,
	RepairService,
	SessionHistory,
	type BatchProgressDetail,
	type RepairValidator,
} from './services/repairService';
import { RefreshScheduler } from './services/refreshScheduler';
import type { BatchItemInput } from './core/repair/batch';
import {
	SemanticGraphHealerSettingTab,
	applyOnboardingFinish,
	enqueuePersist,
	markOnboardingCompleted,
	type SettingsProfileDeps,
} from './settings';
import { DEFAULT_SETTINGS, parseJsonSafe, settingsSchema, type PluginSettings } from './types';
import {
	DashboardStore,
	IGNORE_LIST_CHANGED_EVENT,
	excludeIgnoredFindings,
	ignorePairForFinding,
	scopeApplyAllInputs,
} from './ui/dashboardStore.svelte';
import { DashboardView, DASHBOARD_VIEW_TYPE, type DashboardExportFormat } from './ui/dashboardView';
import { loadGraphData } from './ui/3d/graphData';
import { View3d, VIEW3D_VIEW_TYPE } from './ui/3d/view3d';
import { openViewLeaf } from './ui/openViewLeaf';
import {
	findingsToCsv,
	findingsToJson,
	findingsToMarkdown,
	healthReportToMarkdown,
} from './ui/exportBuilders';
import { writeExport, type ExportWriteDeps, type ExportWriteError } from './ui/exportWrite';
import {
	OnboardingModal,
	persistOnboardingDecision,
	runFirstRunOnboarding,
	type OnboardingData,
	type OnboardingPersistDeps,
} from './ui/onboardingModal';
import { ConfirmActionModal } from './ui/confirmActionModal';
import {
	RepairConfirmationModal,
	type ConfirmationToken,
	type RepairSummary,
	type RepairSummaryFile,
} from './ui/repairConfirmationModal';
import { ANALYSIS_WORKER_SOURCE } from './workers/workerSource';
import { DisabledAiPort, type AiProviderPort, type AiTransport } from './ai/port';
import { buildSystem1Port, type System1Adapter } from './ai/system1Adapter';
import { buildAiValidators } from './ai/validators';
import { buildEmbedPort, buildTribunalPorts, tribunalServiceFromPorts } from './ai/providerFactory';
import { productionLoader } from './ai/inPluginEmbeddings';
import { EmbeddingCache, embeddingDbName, openEmbeddingCache } from './ai/embeddingCache';
import { TribunalService } from './ai/tribunal';
import { buildContextText, excerptFor, type ExcerptReader } from './ai/contentAware';
import {
	buildSemanticSuggestionsService,
	type SemanticSuggestionsService,
} from './ai/semanticSuggestions';

/** The injected surface the dashboard export handler composes over: a vault writer, the folder setting, and one Notice line. */
export interface DashboardExportDeps {
	/** The vault adapter surface plus the injected clock, as the export writer consumes it. */
	write: ExportWriteDeps;
	/** Reads the settings-chosen export folder at click time. */
	folderSetting(): string;
	/** Surfaces exactly one typed outcome line per export attempt. */
	notify(message: string): void;
}

/** The export handler outcome: the written path, or a typed failure kind. */
export type DashboardExportOutcome =
	| { ok: true; path: string }
	| { ok: false; error: { kind: 'nothing-to-export' } | { kind: 'build-failed' } | ExportWriteError };

/**
 * The dashboard export handler: builds content from the snapshot read at
 * click time and writes it through the collision-safe writer, surfacing
 * exactly one typed Notice per outcome. An absent snapshot is the typed
 * nothing-to-export failure with zero adapter calls; a builder throw is the
 * typed build-failed failure, also with zero adapter calls; a writer failure
 * Notices its kind and the target path or folder - never raw adapter error
 * text. The writer's own notify stays unused here so one attempt can never
 * produce two Notices.
 */
export async function runDashboardExport(
	format: DashboardExportFormat,
	snapshot: DetectionReport | null,
	deps: DashboardExportDeps,
): Promise<DashboardExportOutcome> {
	if (snapshot === null) {
		deps.notify('Semantic Graph Healer: export failed (nothing-to-export)');
		return { ok: false, error: { kind: 'nothing-to-export' } };
	}
	let content: string;
	let topic: string;
	let extension: string;
	let now: number;
	try {
		now = deps.write.now();
		switch (format) {
			case 'csv':
				content = findingsToCsv(snapshot);
				topic = 'findings';
				extension = 'csv';
				break;
			case 'json':
				content = findingsToJson(snapshot, now);
				topic = 'findings';
				extension = 'json';
				break;
			case 'markdown':
				content = findingsToMarkdown(snapshot, now);
				topic = 'findings';
				extension = 'md';
				break;
			case 'health':
				content = healthReportToMarkdown(snapshot, now);
				topic = 'health';
				extension = 'md';
				break;
		}
	} catch {
		// A throwing builder (e.g. an invalid injected clock reaching
		// Date#toISOString) maps to one typed failure Notice - never an
		// unhandled rejection with zero feedback, and never raw error text.
		deps.notify('Semantic Graph Healer: export failed (build-failed)');
		return { ok: false, error: { kind: 'build-failed' } };
	}
	const result = await writeExport(
		{
			exists: (path) => deps.write.exists(path),
			create: (path, data) => deps.write.create(path, data),
			createFolder: (path) => deps.write.createFolder(path),
			now: () => now,
		},
		{ folderSetting: deps.folderSetting(), topic, extension, content },
	);
	if (result.ok) {
		deps.notify(`Export saved to ${result.path}`);
		return result;
	}
	const target = result.error.kind === 'create_failed' ? result.error.path : result.error.folder;
	deps.notify(`Semantic Graph Healer: export failed (${result.error.kind}) for ${target}`);
	return result;
}

/**
 * Plugin entry point: parses persisted settings at the boundary, wires the keychain, logger,
 * metadata port, capability matrix and settings tab, then starts vault tracking and the
 * incremental index once the workspace layout is ready.
 */
export default class SemanticGraphHealerPlugin extends Plugin {
	// The base class declares `settings?: unknown`; narrow it to the parsed shape we install.
	declare settings: PluginSettings;

	// Assigned in async onload(), not the constructor, so `readonly` is not available here.
	private keychain!: KeychainService;
	private logger!: HealerLogger;
	// Public so the lifecycle ordering guard can assert the dirty-set stays empty before
	// layout-ready; `dirtyPaths` is already a public getter on the adapter.
	metadataSource!: NativeMetadataSource;
	private capabilityMatrix!: CapabilityMatrix;
	// Optional ecosystem adapters, constructed at layout-ready only when their
	// capability deep probe is api-ready; they stay null otherwise. Datacore and
	// Smart Connections are deliberate capability-only surfaces (no core
	// consumer); Breadcrumbs feeds the pipeline through integrationSource.
	datacoreAdapter: DatacoreAdapter | null = null;
	smartConnectionsAdapter: SmartConnectionsAdapter | null = null;
	breadcrumbsAdapter: BreadcrumbsAdapter | null = null;
	// The composite metadata source the index, detection and repair reads share:
	// native facts plus Breadcrumbs-derived edges under the loop-free contract.
	integrationSource: CompositeMetadataSource | null = null;
	// The single owner of the analysis worker; registered for dispose on unload.
	workerHost!: WorkerHost;
	// Public so the lifecycle guard can observe the pipeline the plugin owns.
	indexService!: VaultIndexService;
	// The routed runner shared by the index pass and detection: one graph, one route.
	private graphRunner!: GraphRunner;
	private canvasSource!: NativeCanvasSource;
	// Null until layout ready builds the pipeline; the command reports that state.
	private detectionService: DetectionService | null = null;
	// Stable forwarding targets for dashboard stores: created with the plugin,
	// before any service exists, so a leaf opened during startup subscribes to
	// the same target forever; the services re-dispatch their events here once
	// built (alongside the app-wide workspace bridge).
	private readonly reportBus = new EventTarget();
	private readonly repairBus = new EventTarget();
	private indexCache!: LruCache<string, TypedEdge[]>;
	private indexQueue!: SerialQueue;
	// The repair writer queue: separate from indexQueue and the sole owner of repair
	// writes; the index chain is only awaited, never held across a repair (07-08 lock rule).
	repairQueue!: SerialQueue;
	// Public so the lifecycle guard can observe the repair pipeline the plugin owns.
	repairService!: RepairService;
	// Public so the lifecycle guard can observe the post-repair refresh scheduler;
	// null until the repair pipeline is built beside the existing report bridge.
	refreshScheduler: RefreshScheduler | null = null;
	// Kept so onunload closes it only after the last journal write settles.
	repairStore: MementoStore | null = null;
	// Kept so onunload can close the connection after the last write settles.
	private indexStore: IndexStore | null = null;
	// The AI tribunal service (advisory only): constructed beside the other
	// services; its synchronous `rationaleFor` is the Phase 09 supplier read.
	// Public so lifecycle/wiring guards can observe the construction.
	tribunalService: TribunalService | null = null;
	// The embed port (chat/embed split): the in-plugin adapter exactly when an
	// in-plugin embedding route is enabled, otherwise the primary family port.
	// Public so lifecycle/wiring guards can observe the construction.
	aiEmbedPort: AiProviderPort | null = null;
	// The primary family port (chat/embed): the same instance the tribunal
	// composition builds, handed to the repair validators at registration.
	// Public so lifecycle/wiring guards can observe the construction.
	aiPrimaryPort: AiProviderPort | null = null;
	// The optional System-1 (Jev-compatible) decide port: constructed exactly
	// when the System-1 toggle is on, otherwise null. Advisory only — a
	// labeled seam for later automation wiring: no scoring, tribunal, or
	// validator caller consumes it this phase, and its uncalibrated
	// probabilities can never flip a gate (the deterministic fallback is
	// `decideAdvisory` returning null). Public so lifecycle and wiring
	// guards can observe the construction.
	system1Port: System1Adapter | null = null;
	// The device-local embedding cache instance, opened beside the index store.
	embeddingCache: EmbeddingCache | null = null;
	// The semantic-suggestions service (proximity + cross-thematic): built only
	// for an embed-capable configuration, otherwise null and the semantic-link
	// commands resolve to their not-configured Notice. Public so lifecycle and
	// wiring guards can observe the construction; the Phase 12 automation seam.
	semanticSuggestions: SemanticSuggestionsService | null = null;
	// Live AI validator registry: this one array instance is handed to the
	// repair service at construction, so a composition rebuild swaps its
	// contents in place and the next review/batch sees the new validators
	// (and a disabled AI route sees none) without reconstructing the service.
	readonly aiValidators: RepairValidator[] = [];
	// Stable rationale-store fan-out: views subscribe here (never to a
	// tribunal generation), and each rebuilt tribunal service re-points its
	// single internal subscription at this set, so a composition rebuild
	// cannot stale an open dashboard's fill updates.
	private readonly rationaleListeners = new Set<() => void>();
	private unsubscribeTribunalRationales: (() => void) | null = null;
	// Production transport: Obsidian `requestUrl` with throw:false, once.
	private readonly aiTransport: AiTransport = async (req) => {
		const res = await requestUrl({
			url: req.url,
			method: req.method,
			headers: req.headers,
			body: req.body,
			throw: false,
		});
		return { status: res.status, json: res.json };
	};
	private workerModeNotified = false;
	// One-time embedding-cache degradation Notice (quota/memory), mirroring
	// the worker-mode one-time Notice discipline.
	private embeddingCacheDegradedNotified = false;
	// Public automation contract: exactly the five facade methods, delegating
	// lazily to the services built after layout ready. External scripts read it
	// from `app.plugins.getPlugin('semantic-graph-healer').automation`.
	automation!: HealerAutomationApi;
	// The note count captured at pipeline setup: the first published state still has
	// progress.total 0, so the one-time worker Notice must not read it from there.
	private workerModeNoteCount = 0;
	// The dashboard Apply All selection scope: one-shot, set by the dashboard
	// button and read-and-cleared synchronously by the shared loadInputs, so
	// the palette command (no scope) always keeps all-eligible behavior.
	private dashboardApplyAllScope: readonly string[] | null = null;
	// The single Apply All command, named once: the palette registers it and
	// the dashboard button invokes its callback through the same flow.
	private applyAllCommand: ReturnType<typeof buildApplyAllCommand> | null = null;
	// The focus path handed to the 3D view through its deps closure: set right
	// before the leaf open, read during mount, and cleared after the reveal -
	// never serialized into view state.
	private pending3dFocus: string | undefined;

	/**
	 * Builds (or rebuilds) the whole AI composition from the live settings:
	 * tribunal ports + service, embed split, System-1 port, semantic service,
	 * and the live validator registry. Called once at onload and again after
	 * every AI-settings save (the settings tab invokes {@link rebuildAiComposition}),
	 * so endpoint/model/key/timeout/kill-switch changes - including the
	 * privacy profile - apply this session, never only after a reload. The
	 * fresh tribunal service also drops the previous route's rationale cache.
	 */
	rebuildAiComposition(): void {
		const tribunalPorts = buildTribunalPorts(this.settings.ai, this.aiTransport, (id) =>
			this.keychain.get(id),
		);
		this.aiPrimaryPort = tribunalPorts.primary;
		// The AI kill-switch gates System-1 too: with AI off, no route is built.
		this.system1Port =
			this.settings.ai.enabled === false
				? null
				: buildSystem1Port(this.settings.ai, this.aiTransport, (id) => this.keychain.get(id));
		this.aiEmbedPort = buildEmbedPort(this.settings.ai, tribunalPorts.primary, productionLoader);
		this.tribunalService = tribunalServiceFromPorts(this.settings.ai, tribunalPorts, (message) =>
			this.logger.warn(message),
		);
		this.unsubscribeTribunalRationales?.();
		this.unsubscribeTribunalRationales = this.tribunalService.subscribeRationale(() => {
			for (const listener of [...this.rationaleListeners]) listener();
		});
		// Semantic-anchor production binding: the split embed port, facts over
		// the metadata source (the closure runs at reason time), and the
		// embedding cache once opened. Warming and Re-reason both flow through
		// reasonAbout, so both gain the gate. The kill-switch backstop reads
		// live settings at every call site regardless of this construction.
		this.tribunalService?.attachSemanticAnchor({
			...(this.aiEmbedPort === null ? {} : { embedPort: this.aiEmbedPort }),
			...(this.embeddingCache === null ? {} : { embeddingCache: this.embeddingCache }),
			factsFor: (path) => {
				const facts = this.metadataSource.factsForPath(path);
				return facts.ok ? facts.value : undefined;
			},
		});
		// Semantic suggestions share the same named bindings: the split embed
		// port, the embedding cache (late-bound in setupIndexPipeline once it
		// opens), facts over the metadata source (Err reads as unavailable),
		// excerpts over a cachedRead-backed reader, and metrics from a fresh
		// analysis pass. The factory leaves the field null unless the route is
		// embed-capable, so a disabled provider constructs no builder at all.
		this.semanticSuggestions =
			this.aiEmbedPort === null
				? null
				: buildSemanticSuggestionsService({
						port: this.aiEmbedPort,
						cache: this.embeddingCache,
						factsByPath: (path) => {
							const facts = this.metadataSource.factsForPath(path);
							return facts.ok ? facts.value : undefined;
						},
						excerptText: async (path) => {
							const excerpt = await excerptFor(this.excerptReader(), path);
							return excerpt.kind === 'ok' ? excerpt.text : '';
						},
						metricsSupplier: async () => {
							if (this.detectionService === null) return null;
							const analyzed = await this.detectionService.analyze();
							return analyzed.ok ? analyzed.value : null;
						},
					});
		// Validators register only for a chat-capable enabled route; the live
		// array swap above is what makes that decision re-evaluable mid-session.
		const validators = buildAiValidators(this.settings.ai, () => this.aiPrimaryPort ?? new DisabledAiPort());
		this.aiValidators.splice(0, this.aiValidators.length, ...validators);
	}

	override async onload() {
		this.settings = await this.readSettings();
		this.keychain = new KeychainService(this.app, {
			read: () => this.settings,
			write: (next) => {
				this.settings = next;
				return this.saveData(next);
			},
			// The fresh-read commit for fallback mutations: on the same persist
			// tail as every other settings write, it re-reads raw data.json,
			// applies the (possibly async) mutator to the parsed value, and
			// writes back ONLY the ai section - a synced change to any other
			// section survives. The mutator runs inside the tail so a seal reads
			// the seed this commit will actually persist.
			update: (mutate) =>
				enqueuePersist(this, async () => {
					const raw: unknown = await this.loadData();
					const base =
						raw && typeof raw === 'object' && !Array.isArray(raw)
							? (raw as Record<string, unknown>)
							: {};
					const current = parseJsonSafe(raw, settingsSchema, this.settings);
					const mutated = await mutate(current);
					const mergedRaw = { ...base, ai: mutated.ai };
					await this.saveData(mergedRaw);
					// Same canonicalization as readSettings: a legacy synced entry must not
					// turn matching off for the rest of the session after any fallback write.
					this.settings = this.canonicalizeSettings(
						parseJsonSafe(mergedRaw, settingsSchema, this.settings),
					);
				}),
		});
		const migrated = await migrateApiKeyToKeychain(this, this.keychain);
		const healed = await sanitizeApiKeySecretId(this, this.keychain, migrated);
		this.logger = createPluginLogger(() => this.keychain.registeredIds());
		// AI composition from the onload settings snapshot; every later
		// AI-settings save rebuilds it through rebuildAiComposition (see the
		// settings tab hook), so changes apply this session.
		this.rebuildAiComposition();
		if (migrated) {
			this.logger.info('Moved a legacy plaintext key into the device credential store');
		}
		if (healed) {
			// The healing rewrote data.json: re-parse so the settings tab reads the healed file.
			this.settings = await this.readSettings();
		}
		this.metadataSource = new NativeMetadataSource(this.app, (ref) => this.registerEvent(ref));
		this.capabilityMatrix = new CapabilityMatrix(this.app);
		// Automation facade: lazy getters so the five-method contract exists from
		// onload while the services are built after layout ready.
		this.automation = createAutomationApi({
			getDetection: () => this.detectionService,
			getRepair: () => this.repairService ?? null,
		});
		// INF-01: one cleanup path - Component.register runs dispose on unload, which
		// terminates the worker, revokes its Blob URL and rejects pending requests.
		this.workerHost = new WorkerHost({ source: ANALYSIS_WORKER_SOURCE });
		this.register(() => this.workerHost.dispose());
		// INF-03: the structural cache (500 entries / 32 MB soft cap) and the write mutex
		// the index pass composes; both are created once and shared by every pass.
		this.indexCache = new LruCache<string, TypedEdge[]>({
			maxEntries: 500,
			maxBytes: 32 * 1024 * 1024,
			sizeOf: (edges) => JSON.stringify(edges).length,
		});
		this.indexQueue = new SerialQueue();
		// One queue per subsystem: the repair queue owns every repair write and is
		// never the index queue (a repair holds the writer for its whole batch).
		this.repairQueue = new SerialQueue();
		this.addSettingTab(
			new SemanticGraphHealerSettingTab(
				this.app,
				this,
				this.keychain,
				undefined,
				() => this.openOnboardingFromSettings(),
				// Same invalidation path as the row action: the store memo keys on this event.
				() => this.repairBus.dispatchEvent(new CustomEvent(IGNORE_LIST_CHANGED_EVENT)),
			),
		);
		// The dashboard leaf: the factory builds one store per open from the real
		// detection service (subscribed + seeded at open time, when the service
		// exists), and row actions re-enter through the single-repair token flow
		// below - the view itself never writes vault files (T-09-02).
		this.registerView(DASHBOARD_VIEW_TYPE, (leaf) => {
			return new DashboardView(leaf, {
				createStore: () =>
					new DashboardStore({
						// Always the stable buses: a store created before the services
						// exist still receives every later report (seeding via
						// getLastReport covers reports published before the open).
						reports: this.reportBus,
						getLastReport: () => this.detectionService?.getLastReport() ?? null,
						getLastAnalysisReport: () => this.detectionService?.getLastAnalysisReport() ?? null,
						repairReports: this.repairBus,
						// Read live at projection time: the service matcher once the
						// pipeline exists, the canonical settings scan before it.
						isIgnored: (a, b) => this.isPairIgnored(a, b),
					}),
				onRepair: (finding) => this.repairFinding(finding),
				onApplyAll: (selectedIds) => this.applyAllFromDashboard(selectedIds),
				onIgnore: (finding) => this.ignoreFinding(finding),
				onCreateMoc: (suggestion) => this.createMocFromSuggestion(suggestion),
				onExport: (format, snapshot) => {
					void this.exportFromDashboard(format, snapshot);
				},
				// Reasoning tab: the tribunal's synchronous cache is the supplier,
				// and Re-reason forces a fresh vote through reasonAbout.
				rationaleSupplier: (findingId) => this.tribunalService?.rationaleFor(findingId) ?? null,
				subscribeRationales: (listener) => {
					this.rationaleListeners.add(listener);
					return () => {
						this.rationaleListeners.delete(listener);
					};
				},
				onReReason: (findingId) => this.reReasonFinding(findingId),
				onShow3d: (finding) => {
					const path = finding.notes[0];
					if (path === undefined) return;
					void this.open3d(path).catch((error: unknown) => {
						this.logger.warn(
							`3D view failed: ${error instanceof Error ? error.message : String(error)}`,
						);
					});
				},
			});
		});
		this.addCommand({
			id: 'sgh-open-dashboard',
			name: 'Open healing dashboard',
			callback: () => {
				void this.openDashboard();
			},
		});
		// The 3D graph leaf: the factory reads the graph through the same metadata
		// port the worker consumes and the focus path through the pending field.
		// Only the eager view module is imported here - the three.js payload stays
		// behind its dynamic import.
		this.registerView(VIEW3D_VIEW_TYPE, (leaf) => {
			// Resolve the source at use time, not leaf creation: a leaf opened
			// before layout-ready setup must read the composite as soon as
			// integrations attach, never pin the native port captured at creation.
			const graphSource = () => this.integrationSource ?? this.metadataSource;
			return new View3d(leaf, {
				loadGraphData: () =>
					loadGraphData({
						files: () => this.app.vault.getMarkdownFiles().map((file) => file.path),
						edgesForPath: (path) => graphSource().edgesForPath(path),
					}),
				getMetrics: () => this.detectionService?.getLastReport()?.metrics ?? null,
				focusPath: () => this.pending3dFocus,
			});
		});
		this.addCommand(buildOpen3dCommand((path) => this.open3d(path)));
		this.addCommand(buildRunAnalysisCommand(() => this.automation.runAnalysis()));
		this.addCommand(
			buildExportAnalysisJsonCommand(
				() => this.automation.runAnalysis(),
				(path, payload) => this.writeAutomationOutput(path, payload),
			),
		);
		// One registered protocol handler for the whole `sgh` namespace; the
		// operation lives in `op` (Obsidian owns the `action` field).
		const uriHandler = createSghUriHandler({
			automation: this.automation,
			notify: (message) => {
				new Notice(message);
			},
			// Hidden `.sgh/` JSON sink through the shared DataAdapter seam.
			output: (path, payload) => this.writeAutomationOutput(path, payload),
			// Confirmation-gated write seam: execute always prepare -> summarize ->
			// modal -> token -> execute once; undo always opens the confirm modal.
			// Missing services reject inside the guarded closures (typed Notice,
			// zero service calls); no URI token/planId can reach these paths.
			write: {
				prepareBatch: async (inputs) => {
					if (this.repairService === undefined) throw new Error('Repair is not ready yet');
					return this.repairService.prepareBatch(inputs);
				},
				summarizePlan: (plan) => this.summarizePlan(plan),
				openExecuteModal: (summary) => new RepairConfirmationModal(this.app).confirm(summary),
				executeBatch: async (prepared, token) => {
					if (this.repairService === undefined) throw new Error('Repair is not ready yet');
					return this.repairService.executeBatch(prepared, token);
				},
				openUndoModal: ({ batchId }) =>
					new ConfirmActionModal(this.app).confirm({
						title: 'Undo repair batch?',
						message: `Undo batch ${batchId}?`,
						confirmLabel: 'Undo',
						destructive: true,
					}),
			},
		});
		this.registerObsidianProtocolHandler('sgh', (params) => {
			void uriHandler(params);
		});
		for (const cmd of buildCommands(this.capabilityMatrix, undefined, () => {
			// Live cache status in diagnostics, so "degraded" is
			// distinguishable from "no close notes" at a glance.
			const status = this.embeddingCache?.status;
			if (status === 'disabled') {
				return 'Embedding cache: disabled (storage quota) — semantic features degraded.';
			}
			if (status === 'memory') {
				return 'Embedding cache: memory-only (persistence unavailable) — semantic features degraded.';
			}
			return null;
		})) {
			this.addCommand(cmd);
		}
		this.addCommand(
			buildDetectionCommand(async () => {
				if (!this.detectionService) return 'Detection is not ready yet';
				const result = await this.detectionService.run();
				return result.ok
					? `Detection: ${result.value.findings.length} findings across ${result.value.graph.nodes} notes`
					: `Detection failed (${result.error.kind})`;
			}),
		);
		this.addCommand(
			buildRepairCommand(
				() => this.reviewRepairSuggestion(),
				(summary) => new RepairConfirmationModal(this.app).confirm(summary),
			),
		);
		// Semantic-link commands: the top anchored suggestion rides the same
		// review, confirmation-modal and apply seam as the repair command -
		// no second write path. An unconfigured service or an empty result
		// resolves null and the builder Notices the sentence-case empty line.
		this.addCommand(
			buildSemanticLinkCommand({
				id: 'sgh-link-closest-semantic',
				name: 'Link closest semantically related note',
				emptyMessage: 'No semantically close notes found',
				emptyMessageFor: () =>
					this.semanticSuggestions?.lastProximityEmptyReason === 'embed-failed'
						? 'Semantic provider failed; no close notes could be ranked'
						: 'No semantically close notes found',
				loadSuggestion: async () => {
					if (this.settings.ai.enabled === false || this.semanticSuggestions === null) return null;
					const active = this.app.workspace.getActiveFile();
					if (active === null) return null;
					const candidates = await this.semanticSuggestions.proximityFor(active.path);
					return candidates[0]?.suggestion ?? null;
				},
				review: (suggestion) => this.reviewSuggestion(suggestion),
				openModal: (summary) => new RepairConfirmationModal(this.app).confirm(summary),
			}),
		);
		this.addCommand(
			buildSemanticLinkCommand({
				id: 'sgh-link-related-communities',
				name: 'Link related communities',
				emptyMessage: 'No related communities found',
				emptyMessageFor: () =>
					this.semanticSuggestions?.lastCrossThematicEmptyReason === 'embed-failed'
						? 'Semantic provider failed; no related communities could be ranked'
						: 'No related communities found',
				loadSuggestion: async () => {
					if (this.settings.ai.enabled === false || this.semanticSuggestions === null || this.detectionService === null) return null;
					const analyzed = await this.detectionService.analyze();
					if (!analyzed.ok) return null;
					const candidates = await this.semanticSuggestions.crossThematicCandidates(analyzed.value);
					return candidates[0]?.suggestion ?? null;
				},
				review: (suggestion) => this.reviewSuggestion(suggestion),
				openModal: (summary) => new RepairConfirmationModal(this.app).confirm(summary),
			}),
		);
		const applyAllCommand = buildApplyAllCommand(
			() => this.applyAllBatchInputs(),
			{
				prepareBatch: async (batchInputs) => {
					if (this.repairService === undefined) throw new Error('Repair is not ready yet');
					return this.repairService.prepareBatch(batchInputs);
				},
				executeBatch: async (prepared, token) => {
					if (this.repairService === undefined) throw new Error('Repair is not ready yet');
					return this.repairService.executeBatch(prepared, token);
				},
			},
			async (prepared) => {
				const summary = await this.summarizePlan(prepared.plan);
				return new RepairConfirmationModal(this.app).confirm({
					...summary,
					title: 'Apply all suggestions',
				});
			},
		);
		this.applyAllCommand = applyAllCommand;
		this.addCommand(applyAllCommand);
		this.app.workspace.onLayoutReady(() => {
			this.metadataSource.start();
			this.capabilityMatrix.evaluate();
			// Optional integrations attach only after evaluation, before the index
			// pipeline reads its first file (T-12-15, T-12-17).
			this.setupIntegrations();
			// VIW-16 first run: fire-and-forget after evaluation so the dependency step
			// receives post-evaluate records; a wizard failure never blocks load (T-09-12).
			void runFirstRunOnboarding({
				onboardingCompleted: this.settings.profile?.onboardingCompleted ?? false,
				open: () => new OnboardingModal(this.app, this.onboardingData()).openOnboarding(),
				persist: (decision) => persistOnboardingDecision(decision, this.onboardingPersistDeps(), true),
				onError: (error) => {
					this.logger.error(
						`Onboarding wizard failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				},
			});
			// Contained at the call site: the host callback must never carry a
			// rejection, and the plugin stays loaded in a degraded state
			// (fail-open UI, fail-closed features) instead of tearing down.
			void this.setupIndexPipeline().catch((error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				this.logger.error(`Index pipeline setup failed: ${message}`);
				new Notice(
					'Index pipeline failed to start - detection and repair are unavailable this session',
				);
			});
		});
	}

	override onunload(): void {
		// Pitfall 15: onunload is synchronous and cannot await IndexedDB. The flush is
		// fire-and-forget and never rethrows; the next start reconciles whatever it loses.
		let flushed: Promise<void> = Promise.resolve();
		try {
			flushed = this.indexService?.flush() ?? Promise.resolve();
		} catch {
			// A synchronous storage failure must still not escape the unload hook.
		}
		try {
			this.indexService?.dispose();
		} catch {
			// dispose clears timers; a failing flush inside it must not break the unload.
		}
		try {
			// The refresh scheduler drops its pending debounce on unload so no
			// detection pass can start into a half-unloaded plugin (idempotent
			// with the Component.register cleanup in setupRepairPipeline).
			this.refreshScheduler?.dispose();
		} catch {
			// A failing dispose must not break the unload hook either.
		}
		// Close only after the last write settled: a leaked connection would block the
		// next session's schema upgrade. close() itself waits for in-flight transactions.
		void flushed.finally(() => this.indexStore?.close()).catch(() => undefined);
		try {
			this.embeddingCache?.close();
		} catch {
			// A failing cache close must not break the unload hook either.
		}

		// The same ordering for the repair journal: every queued journal transition
		// settles first, then the database closes (T-07-17).
		let repairFlushed: Promise<void> = Promise.resolve();
		try {
			repairFlushed = this.flushRepair();
		} catch {
			// A synchronous failure here must not escape the unload hook either.
		}
		void repairFlushed.finally(() => this.repairStore?.close()).catch(() => undefined);
	}

	/**
	 * The one canonicalization of a parsed settings object: the synced ignore
	 * list is normalized, deduped, sorted and capped, and the learned weights are
	 * clamped - the consumer must not depend on another device having written a
	 * canonical list (MD-03). Used by every read AND every in-memory refresh
	 * after a write, so `this.settings` always equals `readSettings()` output.
	 */
	private canonicalizeSettings(parsed: PluginSettings): PluginSettings {
		return {
			...parsed,
			repair: {
				ignoredPairs: canonicalizeEntries(parsed.repair.ignoredPairs, IGNORE_MAX_PAIRS, () => Date.now()),
				learnedWeights: canonicalizeLearnedWeights(parsed.repair.learnedWeights),
				...(parsed.repair.tagPropagation === undefined
					? {}
					: { tagPropagation: parsed.repair.tagPropagation }),
			},
		};
	}

	/** data.json parsed at the boundary and canonicalized once (see {@link canonicalizeSettings}). */
	private async readSettings(): Promise<PluginSettings> {
		return this.canonicalizeSettings(
			parseJsonSafe(await this.loadData(), settingsSchema, DEFAULT_SETTINGS),
		);
	}

	/**
	 * Fire-and-forget journal flush: the repair queue is the sole owner of repair
	 * writes, so its idle promise covers every pending memento transition. Both
	 * settle paths are observed - a failed write must not block the close.
	 */
	private flushRepair(): Promise<void> {
		const idle = this.repairQueue?.idle() ?? Promise.resolve();
		return idle.then(
			() => undefined,
			() => undefined,
		);
	}

	/**
	 * Constructs the optional ecosystem adapters after capability evaluation
	 * (T-12-15, T-12-17): every plugin object comes from
	 * {@link CapabilityMatrix.pluginFor} - never a fresh `App.plugins` cast -
	 * breakers get the real clock and a redacted logger hook, and a failing
	 * construction is logged instead of aborting layout-ready. Datacore and
	 * Smart Connections stay capability-only surfaces; Breadcrumbs feeds the
	 * pipeline through the composite source.
	 */
	private setupIntegrations(): void {
		const matrix = this.capabilityMatrix;
		const breakerFor = (adapter: IntegrationName): CircuitBreaker =>
			new CircuitBreaker(adapter, {
				now: () => Date.now(),
				onStateChange: (transition) => {
					this.logger.debug(
						`Integration ${transition.adapter}: ${transition.from} -> ${transition.to}`,
					);
				},
			});
		// ONE Breadcrumbs breaker shared by the adapter and the composite: the
		// composite purges cached adapter edges only when it observes the same
		// breaker transition the adapter's calls drive. Two instances would leave
		// the composite's breaker permanently closed (HI-01).
		const breadcrumbsBreaker = breakerFor('breadcrumbs');
		try {
			if (matrix.hasDatacoreEnrichment()) {
				this.datacoreAdapter = createDatacoreAdapter({
					plugin: matrix.pluginFor('datacore'),
					breaker: breakerFor('datacore'),
				});
			}
			// The similarity face is optional: the hidden-vector fallback is
			// attachable whenever the plugin is installed (the deep probe gates
			// only the env-surface precedence, never the ajson path).
			if (matrix.hasSmartSimilarity() || !matrix.isMissing('smart-connections')) {
				this.smartConnectionsAdapter = createSmartConnectionsAdapter({
					gate: matrix,
					plugin: matrix.pluginFor('smart-connections'),
					reader: this.hiddenVaultReader(),
					breaker: breakerFor('smart-connections'),
				});
			}
			if (matrix.hasBreadcrumbsEdges()) {
				const breadcrumbsPlugin = matrix.pluginFor('breadcrumbs');
				this.breadcrumbsAdapter = createBreadcrumbsAdapter({
					plugin: breadcrumbsPlugin,
					breaker: breadcrumbsBreaker,
					// Custom Breadcrumbs field labels resolve to canonical directions
					// only through their field group; the probe requires the container.
					fieldGroups: readBreadcrumbsFieldGroups(breadcrumbsPlugin),
				});
			}
		} catch (error) {
			this.logger.warn(
				`Integration setup failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		try {
			this.integrationSource = createCompositeMetadataSource({
				native: this.metadataSource,
				...(this.breadcrumbsAdapter === null ? {} : { adapter: this.breadcrumbsAdapter }),
				breaker: breadcrumbsBreaker,
				onInvalidate: (paths) => {
					for (const path of paths) this.indexService?.invalidate(path);
				},
			});
			this.register(() => this.integrationSource?.dispose());
		} catch (error) {
			this.logger.warn(
				`Composite source setup failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		// A hidden-vector directory alone (no plugin, no deep probe) still gets
		// the fallback adapter: the read is async, so it attaches right after the
		// synchronous wiring instead of gating it.
		if (this.smartConnectionsAdapter === null) {
			void (async () => {
				try {
					const reader = this.hiddenVaultReader();
					if (!(await reader.exists(SMART_ENV_DIR))) return;
					if (this.smartConnectionsAdapter !== null) return;
					this.smartConnectionsAdapter = createSmartConnectionsAdapter({
						gate: matrix,
						plugin: matrix.pluginFor('smart-connections'),
						reader,
						breaker: breakerFor('smart-connections'),
					});
				} catch (error) {
					this.logger.warn(
						`Smart Connections fallback setup failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			})();
		}
	}

	/**
	 * Read-only view over hidden vault folders (the `.smart-env` fallback): the
	 * DataAdapter subset exists/stat/list/read only. `list` entries are
	 * normalized to vault-relative full paths so a relative listing still
	 * resolves against stat/read, and no write method is ever reachable.
	 */
	private hiddenVaultReader(): HiddenVaultReader {
		const adapter: DataAdapter = this.app.vault.adapter;
		const joinPath = (folder: string, entry: string): string => {
			const normalized = entry.replace(/\\/gu, '/');
			if (folder === '' || normalized.startsWith(`${folder}/`)) return normalized;
			return `${folder.replace(/\/+$/u, '')}/${normalized}`;
		};
		return {
			exists: (path) => adapter.exists(path),
			stat: async (path) => {
				const stat = await adapter.stat(path);
				if (stat === null) return null;
				const size: unknown = stat.size;
				// An unreadable size is not an empty file: null makes bounded readers
				// skip the path instead of reading it as 0 bytes.
				if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return null;
				return { size };
			},
			list: async (path) => {
				const listing = await adapter.list(path);
				return {
					files: listing.files.map((entry) => joinPath(path, entry)),
					folders: listing.folders.map((entry) => joinPath(path, entry)),
				};
			},
			read: (path) => adapter.read(path),
		};
	}

	/**
	 * Builds the whole-vault index after layout ready: vault identity, optional per-vault
	 * IndexedDB store, threshold-routed runner, the service itself, its state/progress
	 * forwarding and the vault-event invalidation bridge (04-CONTEXT locked decisions).
	 */
	private async setupIndexPipeline(): Promise<void> {
		const adapter = this.app.vault.adapter;
		const basePath = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
		// One source for the index, detection and repair reads: the composite
		// when it exists (always after layout-ready), the native port otherwise.
		const pipelineSource = this.integrationSource ?? this.metadataSource;
		const store = this.settings.thresholds.persistIndex
			? await openIndexDb(vaultDbName(basePath, Platform.isWin), {
					log: (message) => this.logger.warn(message),
				})
			: null;
		this.indexStore = store;
		// The embedding cache opens beside the index store in its own
		// per-vault database; a user who disabled index persistence keeps the
		// cache memory-only for the session.
		this.embeddingCache = this.settings.thresholds.persistIndex
			? await openEmbeddingCache(embeddingDbName(basePath, Platform.isWin), {
					log: (message) => this.logger.warn(message),
					onDisabled: () => this.notifyEmbeddingCacheDegraded('disabled'),
				})
			: EmbeddingCache.memory({
					onDisabled: () => this.notifyEmbeddingCacheDegraded('disabled'),
				});
		if (this.settings.thresholds.persistIndex && this.embeddingCache?.status === 'memory') {
			this.notifyEmbeddingCacheDegraded('memory');
		}
		// Anchor cache binding: the tribunal gate embeds cache-first from here on.
		this.tribunalService?.attachSemanticAnchor({
			...(this.embeddingCache === null ? {} : { embeddingCache: this.embeddingCache }),
		});
		// The same cache instance late-binds into the semantic-suggestions service.
		if (this.embeddingCache !== null) {
			this.semanticSuggestions?.attachCache(this.embeddingCache);
		}
		const fileCount = this.app.vault.getMarkdownFiles().length;
		this.workerModeNoteCount = fileCount;
		this.graphRunner = routeGraphRunner(
			fileCount,
			{
				createInline: () => new InlineGraphRunner(),
				createWorker: () => new WorkerGraphRunner(this.workerHost),
			},
			this.settings.thresholds.workerThreshold,
		);
		this.indexService = new VaultIndexService({
			files: () =>
				this.app.vault.getMarkdownFiles().map((file) => ({
					path: file.path,
					mtime: file.stat.mtime,
					size: file.stat.size,
				})),
			source: pipelineSource,
			store,
			runner: this.graphRunner,
			cache: this.indexCache,
			queue: this.indexQueue,
			thresholds: this.settings.thresholds,
		});
		this.indexService.addEventListener(INDEX_STATE_EVENT, (event) =>
			this.onIndexState((event as CustomEvent<IndexState>).detail),
		);
		this.indexService.addEventListener(INDEX_PROGRESS_EVENT, (event) => {
			this.app.workspace.trigger(INDEX_PROGRESS_EVENT, (event as CustomEvent<IndexProgress>).detail);
		});
		// Detection reuses the same routed runner and index service; the service waits for
		// the index to idle and publishes its report app-wide for later phases to consume.
		this.canvasSource = new NativeCanvasSource(this.app);
		this.detectionService = new DetectionService({
			runner: this.graphRunner,
			source: pipelineSource,
			canvas: this.canvasSource,
			index: this.indexService,
			files: () => this.app.vault.getMarkdownFiles().map((file) => file.path),
		});
		this.detectionService.addEventListener(DETECTION_REPORT_EVENT, (event) => {
			this.app.workspace.trigger(DETECTION_REPORT_EVENT, (event as CustomEvent<DetectionReport>).detail);
		});
		// Forward into the stable dashboard bus so stores created before this
		// service existed receive the same reports.
		this.detectionService.addEventListener(DETECTION_REPORT_EVENT, (event) => {
			this.reportBus.dispatchEvent(
				new CustomEvent(DETECTION_REPORT_EVENT, { detail: (event as CustomEvent<DetectionReport>).detail }),
			);
		});
		// The analysis report rides the same stable bus: dashboard stores subscribe
		// once and never need to know when the service was constructed.
		this.detectionService.addEventListener(ANALYSIS_REPORT_EVENT, (event) => {
			this.reportBus.dispatchEvent(
				new CustomEvent(ANALYSIS_REPORT_EVENT, { detail: (event as CustomEvent<AnalysisReport>).detail }),
			);
		});
		// Tribunal warming: on each report arrival, fire-and-forget reason
		// about at most the 20 highest-confidence findings through the
		// configured ports only. An unconfigured provider warms nothing and
		// makes zero transport calls; failures are redacted-logged, never thrown.
		// The service's synchronous rationaleFor is the supplier the dashboard
		// reasoning view reads (handed through its props by the view seam).
		this.detectionService.addEventListener(DETECTION_REPORT_EVENT, (event) => {
			// Live kill-switch backstop: a setting flipped mid-session stops
			// warming egress even before the composition rebuild lands.
			if (this.settings.ai.enabled === false) return;
			const report = (event as CustomEvent<DetectionReport>).detail;
			void this.tribunalService
				?.warmReport(report.findings)
				.catch(() => this.logger.warn('tribunal warming failed'));
		});
		// Vault events mark dirty; the service invalidates the cache after the 500 ms debounce.
		const vault = this.app.vault;
		this.registerEvent(vault.on('create', (file) => this.indexService.invalidate(file.path)));
		this.registerEvent(vault.on('modify', (file) => this.indexService.invalidate(file.path)));
		this.registerEvent(vault.on('delete', (file) => this.indexService.invalidate(file.path)));
		this.registerEvent(
			vault.on('rename', (file, oldPath) => {
				this.indexService.invalidate(oldPath);
				this.indexService.invalidate(file.path);
			}),
		);
		void this.indexService.start().catch((error: unknown) => {
			this.logger.error(`Index pass failed: ${error instanceof Error ? error.message : String(error)}`);
		});

		// The repair pipeline opens its journal beside the index store and recovers a
		// crashed batch before any repair can be issued.
		await this.setupRepairPipeline(basePath);
	}

	/** One-time user-visible Notice when the embedding cache degrades (quota disabled or memory-only). */
	private notifyEmbeddingCacheDegraded(kind: 'disabled' | 'memory'): void {
		if (this.embeddingCacheDegradedNotified) return;
		this.embeddingCacheDegradedNotified = true;
		new Notice(
			kind === 'disabled'
				? 'Semantic Graph Healer: embedding cache disabled (storage quota) — semantic features will re-fetch embeddings each session'
				: 'Semantic Graph Healer: embedding cache is memory-only — semantic features will re-fetch embeddings each session',
		);
	}

	/** Republishes the service state app-wide and fires the one-time worker-mode Notice. */
	private onIndexState(state: IndexState): void {
		this.app.workspace.trigger(INDEX_STATE_EVENT, state);
		if (shouldNotifyWorkerMode(state, this.workerModeNotified)) {
			this.workerModeNotified = true;
			const notes = state.progress.total || this.workerModeNoteCount;
			new Notice(`Index analysis is running in a background worker (${notes} notes)`);
		}
	}

	// ---------------------------------------------------------------------------
	// Repair pipeline: one service surface over the executor's single write path
	// ---------------------------------------------------------------------------

	/**
	 * Builds the repair pipeline after the index one: the journal (durable when the
	 * index is persisted, in memory otherwise), the executor over its own queue,
	 * the service and the crash recovery. Every collaborator is a real
	 * implementation; only the edges provider reads the metadata cache.
	 */
	private async setupRepairPipeline(basePath: string): Promise<void> {
		const memento = await this.openRepairJournal(basePath);
		// Repair reads share the composite source; the native port stays the fallback.
		const pipelineSource = this.integrationSource ?? this.metadataSource;
		const history = new SessionHistory();
		const executor = new RepairExecutor({
			queue: this.repairQueue,
			memento,
			history,
			vault: this.repairVault(),
			// The P0-06 safety net: after every write the metadata cache must re-parse the
			// file; a positive parse failure rolls the batch back, a timeout only logs.
			oracle: this.repairOracle(),
			now: () => Date.now(),
			log: (message) => this.logger.debug(message),
		});
		// AI branch/tag validators live in the shared aiValidators array: it
		// holds branch/tag validators exactly when an enabled chat-capable
		// provider is configured, and rebuildAiComposition swaps its contents
		// on every AI-settings save. Unconfigured registers nothing: repair
		// stays local-only and never blocks on AI; configured-but-failing
		// rejects fail-closed.
		this.repairService = new RepairService({
			executor,
			plannerValidators: this.aiValidators,
			planner: (suggestion, deps) => {
				// Tag settings are read at plan time through the supplier the
				// service forwards, so a settings change applies to the next plan
				// without reconstructing anything (W-04-3).
				const tagSettings = deps.tagSettings?.();
				// Existence probe for create-moc unique-ify: the exact lookup
				// stays the probe, and the folded existing-paths snapshot
				// (create-moc only) makes collisions detectable in either
				// casing direction. The executor's inside-queue re-check
				// remains the race-proof backstop.
				return planForSuggestion(suggestion, {}, {
					vault: this.repairVault(),
					links: this.repairLinks(),
					metadata: this.repairMetadata(),
					edges: deps.edges,
					constants: DEFAULT_REPAIR_CONSTANTS,
					exists: (path) => this.app.vault.getFileByPath(path) !== null,
					...(suggestion.kind === 'create-moc'
						? { existingPaths: this.app.vault.getMarkdownFiles().map((file) => file.path) }
						: {}),
					...(deps.snapshot === undefined
						? {}
						: {
								notes: deps.snapshot.notes,
								communities: deps.snapshot.communities,
								centrality: deps.snapshot.centrality,
							}),
					...(tagSettings === undefined
						? {}
						: { tagThreshold: tagSettings.threshold, tagExclusions: tagSettings.exclusions }),
				});
			},
			memento,
			history,
			ignore: {
				add: (a, b) => this.ignorePair(a, b),
				has: (a, b) => isIgnored(this.settings.repair.ignoredPairs, a, b),
			},
			// Planner-context snapshot (B-05-1): fresh NoteFacts per plan call via
			// the metadata source (per-path errors skipped), communities and
			// degree centrality from the last detection report's metrics.
			// Staleness bound: facts are current; communities/centrality are as
			// of the last detection run. Before the first report there is no
			// snapshot, and snapshot-dependent planners refuse typed.
			plannerSnapshot: () => {
				const report = this.detectionService?.getLastReport() ?? null;
				if (report === null) return undefined;
				const notes = new Map<string, NoteFacts>();
				for (const file of this.app.vault.getMarkdownFiles()) {
					const facts = pipelineSource.factsForPath(file.path);
					if (facts.ok) notes.set(file.path, facts.value);
				}
				const communities = new Map<string, number>();
				const centrality = new Map<string, number>();
				for (const record of report.metrics) {
					centrality.set(record.path, record.degree);
					if (record.community !== null) communities.set(record.path, record.community);
				}
				return { notes, communities, centrality };
			},
			// Tag-propagation settings read live at plan time (W-04-3): the leaf
			// when present, the planner defaults when absent.
			tagSettings: () => {
				const leaf = this.settings.repair.tagPropagation;
				return leaf === undefined
					? {
							threshold: DEFAULT_TAG_PROPAGATION.threshold,
							exclusions: [...DEFAULT_TAG_PROPAGATION.exclusions],
						}
					: { threshold: leaf.threshold, exclusions: [...leaf.exclusions] };
			},
			// REP-12: weights are read live from the parsed settings (a settings
			// reset therefore takes effect immediately) and feedback persists
			// through the same merge-on-write discipline as the ignore list.
			learning: {
				weights: () => canonicalizeLearnedWeights(this.settings.repair.learnedWeights),
				record: (kind, direction) => this.recordLearnedWeight(kind, direction),
			},
			// The one runtime producer of the merged typed-edge store: the conflict
			// gate reads NativeMetadataSource's edges through the storage merge.
			edges: (path) => {
				const result = pipelineSource.edgesForPath(path);
				return result.ok ? mergeEdges(result.value, []) : [];
			},
			// Only the idle wait: the repair queue owns writes, the index chain is never held.
			index: { whenIdle: () => this.indexService.whenIdle() },
			files: () => this.app.vault.getMarkdownFiles().map((file) => file.path),
			now: () => Date.now(),
			log: (message) => this.logger.debug(message),
		});
		this.repairService.addEventListener(REPAIR_REPORT_EVENT, (event) => {
			this.app.workspace.trigger(REPAIR_REPORT_EVENT, (event as CustomEvent<BatchReport>).detail);
		});
		// Same stable-bus forwarding as the detection reports, for repair and
		// batch-progress events alike.
		this.repairService.addEventListener(REPAIR_REPORT_EVENT, (event) => {
			this.repairBus.dispatchEvent(
				new CustomEvent(REPAIR_REPORT_EVENT, { detail: (event as CustomEvent<BatchReport>).detail }),
			);
		});
		this.repairService.addEventListener(BATCH_PROGRESS_EVENT, (event) => {
			this.repairBus.dispatchEvent(
				new CustomEvent(BATCH_PROGRESS_EVENT, {
					detail: (event as CustomEvent<BatchProgressDetail>).detail,
				}),
			);
		});
		// Post-mutation refresh (REP-13): beside the app-wide bridge, the
		// scheduler subscribes to the same post-execution reports and runs one
		// debounced detection+analysis tick per coalesced mutation. Registered
		// for dispose on unload; onunload also disposes explicitly (idempotent).
		const detection = this.detectionService;
		if (detection !== null) {
			this.refreshScheduler = new RefreshScheduler({
				reports: this.repairService,
				detection,
				log: (message) => this.logger.debug(message),
			});
			this.register(() => this.refreshScheduler?.dispose());
		}
		await this.recoverRepairJournal();
	}

	/**
	 * Opens the repair journal beside the index store: the same persistence
	 * setting gates it. Without a durable journal the service still works through
	 * the in-memory memento, and the Notice states the consequence - undo becomes
	 * session-only.
	 */
	private async openRepairJournal(basePath: string): Promise<MementoPort> {
		if (!this.settings.thresholds.persistIndex) {
			new Notice('Repair history is not persisted; undo is session-only');
			return new InMemoryMemento();
		}
		const store = await openRepairDb(repairDbName(basePath, Platform.isWin), {
			maxBatches: DEFAULT_REPAIR_CONSTANTS.memento.maxBatches,
			maxBytes: DEFAULT_REPAIR_CONSTANTS.memento.maxBytes,
			log: (message) => this.logger.warn(message),
		});
		if (store === null) {
			new Notice('Repair history could not be opened; undo is session-only');
			return new InMemoryMemento();
		}
		this.repairStore = store;
		return store;
	}

	/**
	 * Classifies every batch a crash left prepared and surfaces the outcome: a
	 * conflicted or mixed batch is a Notice, a degraded database or a dropped
	 * record is a Notice - never a silent drop.
	 */
	private async recoverRepairJournal(): Promise<void> {
		const recovered = await this.repairService.recover();
		if (!recovered.ok) {
			new Notice(`Repair recovery failed (${recovered.error.kind})`);
			return;
		}
		for (const report of recovered.value) {
			if (report.state === 'partial' || report.files.some((file) => file.outcome === 'conflict')) {
				new Notice(`Repair recovery: ${report.state} - ${report.message ?? report.batchId}`);
			}
		}
		if (this.repairStore !== null && this.repairStore.status !== 'active') {
			new Notice('Repair history is unavailable; undo is session-only');
		}
		const dropped = this.repairStore?.dropped.length ?? 0;
		if (dropped > 0) {
			new Notice(`Repair history: ${dropped} invalid record(s) were dropped`);
		}
	}

	/**
	 * The one production ignore matcher: the audited `RepairService.isIgnoredPair`
	 * once the pipeline exists, and the canonical settings scan only as the
	 * pre-pipeline fallback (a dashboard opened before layout ready). No second
	 * matching rule is written here.
	 */
	private isPairIgnored(a: string, b: string): boolean {
		return this.repairService === undefined
			? isIgnored(this.settings.repair.ignoredPairs, a, b)
			: this.repairService.isIgnoredPair(a, b);
	}

	/**
	 * Merges one canonical pair into the synced ignore list. The raw data.json is
	 * re-read first and only the ignore list is replaced: another device may have
	 * changed the repair section (or any other) since load, and a whole-object save
	 * would clobber it. Evictions from the cap are surfaced, never silent.
	 */
	private ignorePair(a: string, b: string): Promise<void> {
		// One chain for every merge-on-write settings mutation (ignore list,
		// learned weights, settings-tab saves): a rapid second Ignore click or
		// an Ignore concurrent with a settings save must never merge over a
		// base read before the other write landed.
		return enqueuePersist(this, () => this.writeIgnoredPair(a, b));
	}

	private async writeIgnoredPair(a: string, b: string): Promise<void> {
		const normalized = normalizePair(a, b);
		if (!normalized.ok) {
			throw new Error(
				normalized.error.kind === 'self_pair'
					? `cannot ignore ${normalized.error.path} with itself`
					: 'cannot ignore an empty path',
			);
		}
		const raw: unknown = await this.loadData();
		const base =
			raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
		const rawRepair =
			base.repair && typeof base.repair === 'object' && !Array.isArray(base.repair)
				? (base.repair as Record<string, unknown>)
				: {};
		const existing = canonicalizeEntries(rawRepair.ignoredPairs, IGNORE_MAX_PAIRS, () => Date.now());
		const merged = mergePairs(existing, [normalized.value], IGNORE_MAX_PAIRS, () => Date.now());
		if (merged.evicted.length > 0) {
			new Notice(`Ignore list is full: dropped ${merged.evicted.length} oldest pair(s)`);
		}
		const mergedRaw = { ...base, repair: { ...rawRepair, ignoredPairs: merged.pairs } };
		await this.saveData(mergedRaw);
		// The in-memory copy follows what was actually persisted, not the stale pre-merge list.
		this.settings = parseJsonSafe(mergedRaw, settingsSchema, this.settings);
		// Projections holding the old memo re-read the matcher: one event per write.
		this.repairBus.dispatchEvent(new CustomEvent(IGNORE_LIST_CHANGED_EVENT));
	}

	/**
	 * Records one REP-12 feedback outcome into the synced learned weights. The
	 * raw data.json is re-read first and only the weights leaf is replaced -
	 * the identical sync-clobber discipline as {@link ignorePair} - so a
	 * concurrent edit to any other section survives a learning write.
	 */
	private recordLearnedWeight(kind: SuggestionKind, direction: LearningDirection): Promise<void> {
		// Same tail as every other merge-on-write settings mutation: a record
		// racing an ignore (or a settings save) re-reads after it, never before.
		return enqueuePersist(this, () => this.writeLearnedWeight(kind, direction));
	}

	private async writeLearnedWeight(kind: SuggestionKind, direction: LearningDirection): Promise<void> {
		const raw: unknown = await this.loadData();
		const base =
			raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
		const rawRepair =
			base.repair && typeof base.repair === 'object' && !Array.isArray(base.repair)
				? (base.repair as Record<string, unknown>)
				: {};
		const current = canonicalizeLearnedWeights(rawRepair.learnedWeights);
		const next = adjust(kind, direction, current);
		const mergedRaw = { ...base, repair: { ...rawRepair, learnedWeights: next } };
		await this.saveData(mergedRaw);
		// The in-memory copy follows what was actually persisted, not the stale pre-merge record.
		this.settings = parseJsonSafe(mergedRaw, settingsSchema, this.settings);
	}

	/**
	 * Obsidian calls this when data.json changed on disk (Sync, another device):
	 * re-read it so the next write never resurrects a stale copy.
	 */
	override async onExternalSettingsChange(): Promise<void> {
		this.settings = await this.readSettings();
		// A synced data.json may carry a new ignore list: projections re-read it.
		this.repairBus.dispatchEvent(new CustomEvent(IGNORE_LIST_CHANGED_EVENT));
	}

	/**
	 * The Apply All inputs: every repairable finding of the last detection
	 * report, carried with its finding so the batch gate reads the finding
	 * confidence exactly as the single-repair route does. Kinds without a
	 * planner are excluded here; the gate still decides eligibility, skips
	 * and reasons for everything that reaches `prepareBatch`.
	 *
	 * An explicit scope (or the one-shot dashboard scope, read and cleared
	 * synchronously at flow start) scopes the batch to the selected
	 * findings through {@link scopeApplyAllInputs}; no scope keeps today's
	 * all-eligible behavior for the palette command.
	 */
	private applyAllBatchInputs(scope?: readonly string[]): BatchItemInput[] {
		const effectiveScope = scope ?? this.dashboardApplyAllScope;
		this.dashboardApplyAllScope = null;
		const report = this.detectionService?.getLastReport() ?? null;
		if (report === null) return [];
		const supported = new Set(REPAIR_PLANNERS.map((planner) => planner.kind));
		// The second read-only call site of the projection helper: a permanently
		// ignored pair is never re-proposed by a batch, scoped or not.
		const findings = excludeIgnoredFindings(report.findings, (a, b) => this.isPairIgnored(a, b));
		return scopeApplyAllInputs({ ...report, findings }, effectiveScope ?? [], supported);
	}

	/**
	 * The dashboard Apply All button: sets the one-shot selection scope and
	 * invokes the single shared Apply All command, so the identical
	 * prepare -> token -> execute handshake runs over exactly the selected
	 * items (an empty selection keeps the all-eligible behavior).
	 */
	private applyAllFromDashboard(selectedIds: readonly string[]): void {
		this.dashboardApplyAllScope = selectedIds;
		this.applyAllCommand?.callback?.();
	}

	/**
	 * A dashboard export button: composes the production handler over the
	 * snapshot the view host read from the store at click time (never a
	 * report captured at factory time), the real vault adapter surface, the
	 * settings export folder, and the wall clock. The handler surfaces
	 * exactly one typed Notice per outcome.
	 */
	private async exportFromDashboard(
		format: DashboardExportFormat,
		snapshot: DetectionReport | null,
	): Promise<void> {
		// Existence reads through the low-level adapter; creation goes through
		// the Vault surface, whose create/createFolder throw on existing paths.
		const vault = this.app.vault;
		await runDashboardExport(format, snapshot, {
			write: {
				exists: (path) => vault.adapter.exists(path),
				create: (path, data) => vault.create(path, data),
				createFolder: async (path) => {
					await vault.createFolder(path);
				},
				now: () => Date.now(),
			},
			folderSetting: () => this.settings.profile?.exportFolder ?? '',
			notify: (message) => {
				new Notice(message);
			},
		});
	}

	/**
	 * A dashboard Re-reason click: resolves the finding in the last detection
	 * report and forces a fresh tribunal vote through `reasonAbout` (which
	 * always re-invokes both models and replaces the cached rationale the
	 * reasoning view then re-reads). Advisory only - it annotates, never
	 * writes. Failures are redacted-logged; the view never spins forever.
	 */
	private async reReasonFinding(findingId: string): Promise<void> {
		if (this.settings.ai.enabled === false) return;
		const finding = this.detectionService
			?.getLastReport()
			?.findings.find((candidate) => candidate.id === findingId);
		if (finding === undefined) {
			this.logger.warn('re-reason: finding not in last report');
			return;
		}
		try {
			// The vote carries the finding's first-note context (name +
			// headings + bounded excerpt) - the content-aware text the
			// tribunal prompt was built to judge, not explanation alone.
			const contextText = await this.contextTextFor(finding);
			await this.tribunalService?.reasonAbout(finding, contextText);
		} catch {
			this.logger.warn('tribunal re-reason failed');
		}
	}

	/**
	 * Tribunal context text for one finding: its first note's facts plus a
	 * scoped, bounded, secret-redacted excerpt. Any unavailable leg
	 * degrades to facts-only text, and total absence to undefined (the
	 * explanation-only prompt) - never a throw across the seam.
	 */
	private async contextTextFor(finding: Finding): Promise<string | undefined> {
		const path = finding.notes[0];
		if (path === undefined) return undefined;
		try {
			const factsResult = this.metadataSource?.factsForPath(path);
			const facts = factsResult?.ok ? factsResult.value : undefined;
			const excerpt = await excerptFor(this.excerptReader(), path);
			const text = buildContextText(facts, excerpt.kind === 'ok' ? excerpt.text : '');
			return text === '' ? undefined : text;
		} catch {
			return undefined;
		}
	}

	/**
	 * A dashboard row's Ignore action: derives the canonical pair from the
	 * finding's first two notes and reaches the same private ignore entry
	 * the settings ignore list uses. A typed skip Notices with zero writes;
	 * any throw from the write becomes one typed failure Notice.
	 */
	private ignoreFinding(finding: Finding): void {
		const derivation = ignorePairForFinding(finding);
		if (derivation.skipped) {
			new Notice(`Semantic Graph Healer: ignore skipped (${derivation.reason})`);
			return;
		}
		const [a, b] = derivation.pair;
		const notifyFailure = (kind: string, message?: string): void => {
			const detail = message === undefined ? '' : `: ${message}`;
			new Notice(`Semantic Graph Healer: ignore failed (${kind})${detail}`);
		};
		const service = this.repairService;
		// Before the pipeline exists there is no learning port: the pair-only
		// merge write persists the ignore and records nothing (REP-12).
		if (service === undefined) {
			void this.ignorePair(a, b).catch((cause: unknown) => {
				const error = toGraphError(cause);
				notifyFailure(error.kind, error.kind === 'vault' ? error.message : undefined);
			});
			return;
		}
		// With the pipeline, the ignore re-enters the service: the pair write and
		// the ignored-feedback record are one operation (the kind is carried).
		void service
			.ignorePair(a, b, finding.suggestion.kind)
			.then((result) => {
				if (result.ok) return;
				notifyFailure(
					result.error.kind,
					result.error.kind === 'vault' ? result.error.message : undefined,
				);
			})
			.catch((cause: unknown) => {
				const error = toGraphError(cause);
				notifyFailure(error.kind, error.kind === 'vault' ? error.message : undefined);
			});
	}

	/**
	 * The command's review closure: the active note's first repairable finding from
	 * the last detection report (canonical kind-then-id order), planned into a
	 * summary plus the apply callback. Null means "nothing to repair" - the command
	 * says so and opens no modal.
	 */
	private async reviewRepairSuggestion(): Promise<{
		summary: RepairSummary;
		apply: (token: ConfirmationToken) => Promise<string>;
	} | null> {
		const report = this.detectionService?.getLastReport() ?? null;
		if (report === null || this.repairService === undefined) return null;
		const active = this.app.workspace.getActiveFile();
		if (active === null) return null;
		const supported = new Set(REPAIR_PLANNERS.map((planner) => planner.kind));
		const finding = report.findings
			.filter(
				(candidate) =>
					candidate.notes.includes(active.path) && supported.has(candidate.suggestion.kind),
			)
			.sort(
				(a, b) =>
					compareCodeUnits(a.suggestion.kind, b.suggestion.kind) || compareCodeUnits(a.id, b.id),
			)[0];
		if (finding === undefined) return null;
		return this.reviewSuggestion(finding.suggestion);
	}

	/**
	 * The typed review seam: review the suggestion into a plan, summarize it for
	 * the confirmation modal, and return the token-gated apply. A refusal is
	 * returned with its typed kind - the caller decides how to surface it -
	 * instead of being flattened into null.
	 */
	private async reviewSuggestionTyped(suggestion: Suggestion): Promise<
		| {
				readonly ok: true;
				readonly summary: RepairSummary;
				readonly apply: (token: ConfirmationToken) => Promise<string>;
		  }
		| { readonly ok: false; readonly kind: string }
	> {
		if (this.repairService === undefined) return { ok: false, kind: 'repair-not-ready' };
		const planned = await this.repairService.review(suggestion);
		if (!planned.ok) {
			this.logger.debug(`repair review rejected ${suggestion.kind}: ${planned.error.kind}`);
			return { ok: false, kind: planned.error.kind };
		}
		const plan = planned.value;
		const summary = await this.summarizePlan(plan);
		return {
			ok: true,
			summary,
			apply: async (token) => {
				const applied = await this.repairService.apply(plan, token);
				if (applied.ok) {
					return `Repair ${applied.value.state}: ${applied.value.files.length} file(s)`;
				}
				if (applied.error.kind === 'journal') {
					return 'Repair applied; history could not be recorded';
				}
				return `Repair failed (${applied.error.kind})`;
			},
		};
	}

	/**
	 * The one review seam both single-repair surfaces share (the command and a
	 * dashboard row): the typed review, with a refusal flattened to null -
	 * nothing is applied and no modal opens.
	 */
	private async reviewSuggestion(suggestion: Suggestion): Promise<{
		summary: RepairSummary;
		apply: (token: ConfirmationToken) => Promise<string>;
	} | null> {
		const reviewed = await this.reviewSuggestionTyped(suggestion);
		return reviewed.ok ? { summary: reviewed.summary, apply: reviewed.apply } : null;
	}

	/**
	 * The one token-gated repair flow behind every single-suggestion surface:
	 * review into a plan, confirm through the modal, apply exactly once with
	 * its token, and report the typed outcome. The optional title lets a
	 * surface name the plan it confirms without forking the flow, so the MOC
	 * path and the finding path cannot drift. A refusal names its typed kind:
	 * an empty or unsafe MOC title must not read like a healthy no-op.
	 */
	private async runRepairTokenFlow(suggestion: Suggestion, title?: string): Promise<void> {
		const reviewed = await this.reviewSuggestionTyped(suggestion);
		if (!reviewed.ok) {
			new Notice(`Cannot repair ${suggestion.kind}: ${reviewed.kind}`);
			return;
		}
		const summary = title === undefined ? reviewed.summary : { ...reviewed.summary, title };
		const token = await new RepairConfirmationModal(this.app).confirm(summary);
		if (token === null) return;
		new Notice(await reviewed.apply(token));
	}

	/** One repair failure becomes a typed Notice; only a vault error keeps its message. */
	private notifyRepairFailure(cause: unknown): void {
		const error = toGraphError(cause);
		const detail = error.kind === 'vault' ? `: ${error.message}` : '';
		new Notice(`Semantic Graph Healer: repair failed (${error.kind})${detail}`);
	}

	/**
	 * A dashboard row's Repair action: the same bounded token flow as the
	 * repair command - review this finding's suggestion, confirmation modal,
	 * then apply with the modal's token exactly once. The UI reaches this only
	 * through the injected callback and holds no executor (T-09-02).
	 */
	private repairFinding(finding: Finding): void {
		void this.runRepairTokenFlow(finding.suggestion).catch((cause: unknown) => {
			this.notifyRepairFailure(cause);
		});
	}

	/**
	 * A dashboard MOC row's Create action: the analysis suggestion re-enters
	 * the same review/modal/token/apply seam as every repair, with the summary
	 * retitled for the created map of content. The planner - never the UI -
	 * owns the target path and its safety checks (T-131-03, T-131-04).
	 */
	private createMocFromSuggestion(moc: MocSuggestion): void {
		// The payload title is what the planner turns into the file: the confirmation
		// must name the file that will be created, never the ranking label.
		const plannedTitle = moc.suggestion.payload.title;
		void this.runRepairTokenFlow(moc.suggestion, `Create map of content: ${plannedTitle}`).catch(
			(cause: unknown) => {
				this.notifyRepairFailure(cause);
			},
		);
	}

	/**
	 * The wizard data from the just-evaluated matrix: records rendered verbatim
	 * (id, state, display name, feature label) plus the injected missing wording.
	 * The wizard never re-probes dependencies mid-flow.
	 */
	private onboardingData(): OnboardingData {
		return {
			records: this.capabilityMatrix.records().map((record) => ({
				id: record.id,
				state: record.state,
				name: capabilityDisplayName(record.id),
				featureLabel: capabilityFeatureLabel(record.id),
			})),
			missingLabels: this.capabilityMatrix.missingLabels(),
			initialProfile: this.settings.profile?.active ?? 'balanced',
			exportFolder: this.settings.profile?.exportFolder ?? '',
		};
	}

	/** The persistence seam over the settings profile helpers (one merge-on-write save each). */
	private onboardingPersistDeps(): OnboardingPersistDeps {
		const deps = this as unknown as SettingsProfileDeps;
		return {
			finish: async (profile, folder, markCompleted) => {
				await applyOnboardingFinish(deps, profile, folder, markCompleted);
				// A preset chosen in the wizard (privacy/balanced flips the AI
				// kill-switch) applies to the live composition immediately.
				this.rebuildAiComposition();
			},
			completeOnboarding: () => markOnboardingCompleted(deps, true),
		};
	}

	/**
	 * The settings manual re-open: same wizard, never a first run - a finished
	 * close applies the chosen profile and folder, a skipped close writes
	 * nothing, and the completion flag is never reset.
	 */
	private openOnboardingFromSettings(): void {
		void new OnboardingModal(this.app, this.onboardingData())
			.openOnboarding()
			.then((decision) => persistOnboardingDecision(decision, this.onboardingPersistDeps(), false))
			.catch((error: unknown) => {
				this.logger.error(
					`Onboarding wizard failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
	}

	/** Opens (or reveals) the single dashboard leaf. */
	private async openDashboard(): Promise<void> {
		await openViewLeaf(this.app.workspace, DASHBOARD_VIEW_TYPE);
	}

	/**
	 * Opens (or reveals) the single 3D leaf and focuses it on `focusPath`.
	 * The path travels through the deps closure, never view state: the field is
	 * set before the open, readable during mount via `focusPath()`, and cleared
	 * after the reveal - the already-mounted view gets it directly.
	 */
	private async open3d(focusPath?: string): Promise<void> {
		this.pending3dFocus = focusPath;
		try {
			await openViewLeaf(this.app.workspace, VIEW3D_VIEW_TYPE);
			const leaf = this.app.workspace.getLeavesOfType(VIEW3D_VIEW_TYPE)[0];
			const view = leaf?.view;
			if (view instanceof View3d) view.focusNote(focusPath);
		} finally {
			this.pending3dFocus = undefined;
		}
	}

	/**
	 * The one hidden-root JSON sink both the URI handler and the export command
	 * share: DataAdapter exists/mkdir/write plus Obsidian's normalizePath - never
	 * vault.create/modify - with path policy staying in outputWrite.ts.
	 */
	private writeAutomationOutput(path: string, payload: unknown): Promise<OutputWriteResult> {
		return writeAutomationJson(
			{
				exists: (target) => this.app.vault.adapter.exists(target),
				mkdir: (target) => this.app.vault.adapter.mkdir(target),
				write: (target, data) => this.app.vault.adapter.write(target, data),
				normalizePath: (target) => normalizePath(target),
			},
			path,
			payload,
		);
	}

	/** The modal's preview: per-file before/after line counts and one count per step kind. */
	private async summarizePlan(plan: RepairPlan): Promise<RepairSummary> {
		const files: RepairSummaryFile[] = [];
		for (const step of plan.steps) {
			const before = await this.readNote(step.file);
			files.push({
				path: step.file,
				kind: step.kind,
				beforeLines: lineCount(before),
				afterLines: lineCount(previewAfter(step, before)),
				destructive: plan.reason.destructive === true,
			});
		}
		const countsByKind: Record<string, number> = {};
		for (const step of plan.steps) {
			countsByKind[step.kind] = (countsByKind[step.kind] ?? 0) + 1;
		}
		return { planId: plan.id, title: `Repair: ${plan.reason.suggestionKind}`, files, countsByKind };
	}

	/**
	 * The production excerpt reader for semantic-suggestion text: a stat-size
	 * probe over `getFileByPath` plus a scoped `cachedRead` of exactly the one
	 * requested path. The size gate and bounds live in `contentAware`.
	 */
	private excerptReader(): ExcerptReader {
		return {
			sizeOf: (path) => this.app.vault.getFileByPath(path)?.stat.size ?? null,
			read: async (path) => {
				const file = this.app.vault.getFileByPath(path);
				if (file === null) throw new Error(`no file at ${path}`);
				return this.app.vault.cachedRead(file);
			},
		};
	}

	/** Current note content for the preview; a vanished or unreadable note previews as empty. */
	private async readNote(path: string): Promise<string> {
		const file = this.app.vault.getFileByPath(path);
		if (file === null) return '';
		try {
			return await this.app.vault.read(file);
		} catch {
			return '';
		}
	}

	/** The vault as the executor's port: `process` is the only write primitive. */
	private repairVault(): RepairVault {
		const vault = this.app.vault;
		const requireFile = (path: string) => {
			const file = vault.getFileByPath(path);
			if (file === null) throw new Error(`no file at ${path}`);
			return file;
		};
		return {
			getFile: (path) => vault.getFileByPath(path),
			read: (path) => vault.read(requireFile(path)),
			process: (path, fn) => vault.process(requireFile(path), fn),
			// Vault/FileManager APIs only (never adapter writes): create throws on
			// an existing path, so a create-file step can never overwrite; deleting
			// goes through trashFile so the user's deletion preference is honoured
			// (and an undone creation stays recoverable from the trash).
			create: (path, data) => vault.create(path, data),
			deleteFile: (path) => this.app.fileManager.trashFile(requireFile(path)),
		};
	}

	/** Obsidian's own link primitives behind the planner's resolver port (D-07). */
	private repairLinks(): {
		parseLinktext(link: string): { path: string; subpath: string };
		linktextPath(link: string): string;
		resolveLinkpath(linkpath: string, sourcePath: string): string | null;
		fileToLinktext(targetPath: string, sourcePath: string): string;
	} {
		return {
			parseLinktext: (link) => parseLinktext(link),
			linktextPath: (link) => linktextPath(link),
			resolveLinkpath: (linkpath, sourcePath) =>
				resolveLinkpath(this.app.metadataCache, linkpath, sourcePath)?.path ?? null,
			fileToLinktext: (targetPath, sourcePath) => {
				const target = this.app.vault.getAbstractFileByPath(targetPath);
				return target instanceof TFile
					? this.app.metadataCache.fileToLinktext(target, sourcePath)
					: targetPath;
			},
		};
	}

	/** The metadata cache behind the planner's oracle port. */
	private repairMetadata(): MetadataOracle {
		return {
			getFileCache: (path) => {
				const file = this.app.vault.getAbstractFileByPath(path);
				return file instanceof TFile ? this.app.metadataCache.getFileCache(file) : null;
			},
		};
	}

	/**
	 * The post-write parse oracle over the real metadata cache. The cache is keyed
	 * by TFile, so the path is resolved first; the event subscription is passed
	 * through unchanged so the oracle unsubscribes exactly the ref it registered.
	 */
	private repairOracle(): MetadataCacheOracle<EventRef> {
		const cache = this.app.metadataCache;
		const vault = this.app.vault;
		return new MetadataCacheOracle({
			getFileCache: (path) => {
				const file = vault.getAbstractFileByPath(path);
				return file instanceof TFile ? cache.getFileCache(file) : null;
			},
			on: (name, callback) => cache.on(name, (file) => callback(file)),
			offref: (ref) => cache.offref(ref),
		});
	}
}

/** Line count of one note image; the confirmation summary's only unit. */
function lineCount(content: string): number {
	return content.split('\n').length;
}

/**
 * The after-image of one step for the confirmation preview, computed with the
 * exact primitives the executor uses. The switch mirrors the executor's step
 * dispatch: a new step kind fails typecheck here instead of previewing nothing.
 */
function previewAfter(step: RepairStep, before: string): string {
	switch (step.kind) {
		case 'append-link':
			return appendManagedLink(before, step.linktext);
		case 'frontmatter-link-edit':
			return orSame(applyFrontmatterLinkEdit(before, {}, step.from, step.to), before);
		case 'frontmatter-link-insert':
			return orSame(applyFrontmatterLinkInsert(before, {}, step.key, step.linktext), before);
		case 'body-link-edit':
			return orSame(applyBodyLinkEdit(before, step.from, step.to), before);
		case 'frontmatter-value-rewrite':
			return orSame(applyFrontmatterValueRewrite(before, {}, step.key, step.from, step.to), before);
		case 'frontmatter-link-remove':
			return orSame(applyFrontmatterLinkRemove(before, {}, step.key, step.linktext), before);
		case 'body-link-remove':
			return orSame(applyBodyLinkRemove(before, step.linktext), before);
		case 'create-file':
			return step.content;
		case 'frontmatter-tag-insert':
			return orSame(applyFrontmatterTagInsert(before, {}, step.tag), before);
		default: {
			const unhandled: never = step;
			return unhandled;
		}
	}
}

/** A preview that cannot apply keeps the pre-image: the modal shows "no change", never a guess. */
function orSame(result: { ok: true; value: string } | { ok: false }, before: string): string {
	return result.ok ? result.value : before;
}
