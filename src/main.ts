import { Plugin } from 'obsidian';
import { NativeMetadataSource } from './adapters/nativeMetadataSource';
import { buildCommands } from './commands';
import { WorkerHost } from './infra/workerHost';
import { CapabilityMatrix } from './services/capabilityMatrix';
import { KeychainService, migrateApiKeyToKeychain, sanitizeApiKeySecretId } from './services/keychainService';
import { createPluginLogger, type HealerLogger } from './services/logger';
import { SemanticGraphHealerSettingTab } from './settings';
import { DEFAULT_SETTINGS, parseJsonSafe, settingsSchema, type PluginSettings } from './types';
import { ANALYSIS_WORKER_SOURCE } from './workers/workerSource';

/**
 * Plugin entry point: parses persisted settings at the boundary, wires the keychain, logger,
 * metadata port, capability matrix and settings tab, then starts vault tracking once the
 * workspace layout is ready.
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
		this.addSettingTab(new SemanticGraphHealerSettingTab(this.app, this, this.keychain));
		for (const cmd of buildCommands(this.capabilityMatrix)) {
			this.addCommand(cmd);
		}
		this.app.workspace.onLayoutReady(() => {
			this.metadataSource.start();
			this.capabilityMatrix.evaluate();
		});
	}

	override onunload() {}
}
