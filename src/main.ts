import { FileSystemAdapter, Notice, Platform, Plugin } from 'obsidian';
import { NativeCanvasSource } from './adapters/nativeCanvasSource';
import { NativeMetadataSource } from './adapters/nativeMetadataSource';
import { buildCommands, buildDetectionCommand } from './commands';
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
import type { DetectionReport } from './core/detection/types';
import { openIndexDb, vaultDbName, type IndexStore } from './infra/indexedDbIndex';
import { LruCache } from './infra/lruCache';
import { SerialQueue } from './infra/serialQueue';
import { WorkerGraphRunner } from './infra/workerGraphRunner';
import { WorkerHost } from './infra/workerHost';
import type { TypedEdge } from './model/graph';
import type { GraphRunner } from './ports/graphEngine';
import { CapabilityMatrix } from './services/capabilityMatrix';
import { DETECTION_REPORT_EVENT, DetectionService } from './services/detectionService';
import { KeychainService, migrateApiKeyToKeychain, sanitizeApiKeySecretId } from './services/keychainService';
import { createPluginLogger, type HealerLogger } from './services/logger';
import { SemanticGraphHealerSettingTab } from './settings';
import { DEFAULT_SETTINGS, parseJsonSafe, settingsSchema, type PluginSettings } from './types';
import { ANALYSIS_WORKER_SOURCE } from './workers/workerSource';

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
	// The single owner of the analysis worker; registered for dispose on unload.
	workerHost!: WorkerHost;
	// Public so the lifecycle guard can observe the pipeline the plugin owns.
	indexService!: VaultIndexService;
	// The routed runner shared by the index pass and detection: one graph, one route.
	private graphRunner!: GraphRunner;
	private canvasSource!: NativeCanvasSource;
	// Null until layout ready builds the pipeline; the command reports that state.
	private detectionService: DetectionService | null = null;
	private indexCache!: LruCache<string, TypedEdge[]>;
	private indexQueue!: SerialQueue;
	// Kept so onunload can close the connection after the last write settles.
	private indexStore: IndexStore | null = null;
	private workerModeNotified = false;
	// The note count captured at pipeline setup: the first published state still has
	// progress.total 0, so the one-time worker Notice must not read it from there.
	private workerModeNoteCount = 0;

	override async onload() {
		this.settings = parseJsonSafe(await this.loadData(), settingsSchema, DEFAULT_SETTINGS);
		this.keychain = new KeychainService(this.app, {
			read: () => this.settings,
			write: (next) => {
				this.settings = next;
				return this.saveData(next);
			},
		});
		const migrated = await migrateApiKeyToKeychain(this, this.keychain);
		const healed = await sanitizeApiKeySecretId(this, this.keychain, migrated);
		this.logger = createPluginLogger(() => this.keychain.registeredIds());
		if (migrated) {
			this.logger.info('Moved a legacy plaintext key into the device credential store');
		}
		if (healed) {
			// The healing rewrote data.json: re-parse so the settings tab reads the healed file.
			this.settings = parseJsonSafe(await this.loadData(), settingsSchema, DEFAULT_SETTINGS);
		}
		this.metadataSource = new NativeMetadataSource(this.app, (ref) => this.registerEvent(ref));
		this.capabilityMatrix = new CapabilityMatrix(this.app);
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
		this.addSettingTab(new SemanticGraphHealerSettingTab(this.app, this, this.keychain));
		for (const cmd of buildCommands(this.capabilityMatrix)) {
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
		this.app.workspace.onLayoutReady(() => {
			this.metadataSource.start();
			this.capabilityMatrix.evaluate();
			void this.setupIndexPipeline();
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
		// Close only after the last write settled: a leaked connection would block the
		// next session's schema upgrade. close() itself waits for in-flight transactions.
		void flushed.finally(() => this.indexStore?.close()).catch(() => undefined);
	}

	/**
	 * Builds the whole-vault index after layout ready: vault identity, optional per-vault
	 * IndexedDB store, threshold-routed runner, the service itself, its state/progress
	 * forwarding and the vault-event invalidation bridge (04-CONTEXT locked decisions).
	 */
	private async setupIndexPipeline(): Promise<void> {
		const adapter = this.app.vault.adapter;
		const basePath = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
		const store = this.settings.thresholds.persistIndex
			? await openIndexDb(vaultDbName(basePath, Platform.isWin), {
					log: (message) => this.logger.warn(message),
				})
			: null;
		this.indexStore = store;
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
			source: this.metadataSource,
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
			source: this.metadataSource,
			canvas: this.canvasSource,
			index: this.indexService,
			files: () => this.app.vault.getMarkdownFiles().map((file) => file.path),
		});
		this.detectionService.addEventListener(DETECTION_REPORT_EVENT, (event) => {
			this.app.workspace.trigger(DETECTION_REPORT_EVENT, (event as CustomEvent<DetectionReport>).detail);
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
}
