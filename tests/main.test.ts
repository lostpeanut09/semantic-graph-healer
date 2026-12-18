import { afterEach, describe, it, expect, vi } from 'vitest';
import { App, Notice, Platform, Plugin, WorkspaceLeaf } from 'obsidian';
import { flushSync } from 'svelte';
import SemanticGraphHealerPlugin from '../src/main';
import type { AnalysisReport } from '../src/core/analysis/types';
import type { MocSuggestion } from '../src/core/analysis/moc';
import type { DetectionReport, Finding } from '../src/core/detection/types';
import type { BatchItemInput } from '../src/core/repair/batch';
import { DASHBOARD_VIEW_TYPE, DashboardView } from '../src/ui/dashboardView';
import { RepairConfirmationModal } from '../src/ui/repairConfirmationModal';
import { INDEX_PROGRESS_EVENT, INDEX_STATE_EVENT } from '../src/core/index/indexState';
import { VaultIndexService } from '../src/core/index/vaultIndexService';
import { IndexedDbIndex, vaultDbName } from '../src/infra/indexedDbIndex';
import { MementoStore, openRepairDb, repairDbName } from '../src/infra/mementoStore';
import { MEMENTO_SCHEMA_VERSION } from '../src/core/repair/repairPlan';
import { fnv1aHex } from '../src/model/hash';
import { NativeMetadataSource } from '../src/adapters/nativeMetadataSource';
import { WorkerHost } from '../src/infra/workerHost';
import { IGNORE_MAX_PAIRS } from '../src/core/repair/ignore';
import { AI_PROVIDER_KEY_ID } from '../src/services/keychainService';
import { HealerLogger } from '../src/services/logger';
import {
	ANALYSIS_REPORT_EVENT,
	DETECTION_REPORT_EVENT,
	DetectionService,
} from '../src/services/detectionService';
import { CapabilityMatrix } from '../src/services/capabilityMatrix';
import { REPAIR_REPORT_EVENT } from '../src/services/repairService';
import { createManifest } from './conftest';
import { MOCK_VAULT_FILES } from './fixtures/mockVault';
import {
	createBreadcrumbsFake,
	createDatacoreFake,
	createSmartConnectionsFakePlugin,
} from './integrations/fakes';

// The edges provider must run both the metadata read and the merge; a spy on the
// pure function proves the second half, which behavior alone cannot observe.
vi.mock('../src/model/graph', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../src/model/graph')>();
	return { ...actual, mergeEdges: vi.fn(actual.mergeEdges) };
});
import { mergeEdges } from '../src/model/graph';

/** The mock's constructor hook, the only seam a Notice assertion can spy on. */
type NoticeHook = { constructor__(message: DocumentFragment | string, duration?: number): void };

/**
 * main.test.ts — plugin lifecycle behaviour.
 * Uses the project's class-based mock from tests/obsidian.ts (resolved via the
 * vitest alias `obsidian → /tests/obsidian.ts`), NOT a plain object literal.
 */
describe('SemanticGraphHealerPlugin', () => {
	const makePlugin = () => {
		const app = App.createConfigured__({ files: {} });
		const manifest = {
			id: 'semantic-graph-healer',
			name: 'Semantic Graph Healer',
			version: '1.0.0',
			minAppVersion: '1.13.2',
			description: 'Diagnoses and repairs structural problems in large Obsidian knowledge graphs',
			author: 'lostpeanut09',
		};
		return new SemanticGraphHealerPlugin(app, manifest);
	};

	describe('class & instantiation', () => {
		it('Plugin class exists', () => {
			expect(SemanticGraphHealerPlugin).toBeDefined();
			expect(typeof SemanticGraphHealerPlugin).toBe('function');
		});

		it('can be instantiated with a mocked App', () => {
			const plugin = makePlugin();
			expect(plugin).toBeDefined();
			expect(plugin instanceof Plugin).toBe(true);
		});
	});

	describe('onload', () => {
		it('does not throw', async () => {
			const plugin = makePlugin();
			await expect(plugin.onload()).resolves.not.toThrow();
		});

		it('registers command sgl-run-diagnostics via addCommand', async () => {
			const plugin = makePlugin();
			const spy = vi.spyOn(plugin, 'addCommand');
			await plugin.onload();
			expect(spy).toHaveBeenCalledWith(
				expect.objectContaining({ id: 'sgl-run-diagnostics' })
			);
		});

		it('registers settings tab via addSettingTab', async () => {
			const plugin = makePlugin();
			const spy = vi.spyOn(plugin, 'addSettingTab');
			await plugin.onload();
			expect(spy).toHaveBeenCalled();
		});

		/** G-01: a raw secret left in `ai.apiKeySecretId` is healed into the keychain on load. */
		describe('legacy secret reference', () => {
			/** `data__` is mock-only, so it is absent from the real `obsidian` Plugin typings. */
			type DataPlugin = Plugin & { data__: unknown };
			const setup = (data: unknown) => {
				const app = App.createConfigured__({ files: {} });
				const plugin = new SemanticGraphHealerPlugin(app, createManifest());
				(plugin as unknown as DataPlugin).data__ = data;
				return { app, plugin };
			};

			it('moves the plaintext into the credential store and rewrites the reference', async () => {
				const { app, plugin } = setup({ ai: { apiKeySecretId: 'sk-legacy-1' } });
				await plugin.onload();
				expect(app.secretStorage.getSecret(AI_PROVIDER_KEY_ID)).toBe('sk-legacy-1');
				const persisted = (plugin as unknown as DataPlugin).data__ as { ai: { apiKeySecretId: string } };
				expect(persisted.ai.apiKeySecretId).toBe(AI_PROVIDER_KEY_ID);
				expect(JSON.stringify(persisted)).not.toContain('sk-legacy-1');
				expect(plugin.settings.ai.apiKeySecretId).toBe(AI_PROVIDER_KEY_ID);
			});

			it('persists an encrypted fallback record when the credential store is unavailable', async () => {
				const { app, plugin } = setup({ ai: { apiKey: 'sk-fallback' } });
				const setSecret = vi.spyOn(app.secretStorage, 'setSecret').mockImplementation(() => {
					throw new Error('Secure storage is not available.');
				});
				try {
					await plugin.onload();
				} finally {
					setSecret.mockRestore();
				}

				const persisted = (plugin as unknown as DataPlugin).data__ as {
					ai: { apiKey?: string; fallbackKeys: Record<string, string>; fallbackSeed: string | null };
				};
				// T-04-31: the plaintext key is gone and the device-local record carries it.
				expect(persisted.ai.apiKey).toBeUndefined();
				expect(persisted.ai.fallbackKeys[AI_PROVIDER_KEY_ID]).toMatch(/^sghk1:/);
				expect(persisted.ai.fallbackSeed).not.toBeNull();
				expect(JSON.stringify(persisted)).not.toContain('sk-fallback');
			});

			it('merges the fallback write into a synced change made after load instead of clobbering it', async () => {
				const { app, plugin } = setup({ ai: {}, diagnostics: { autoRunOnOpen: false }, thresholds: {} });
				const setSecret = vi.spyOn(app.secretStorage, 'setSecret').mockImplementation(() => {
					throw new Error('Secure storage is not available.');
				});
				try {
					await plugin.onload();
					// Another device syncs a change to an unrelated section while this session
					// still holds its pre-sync snapshot in memory.
					((plugin as unknown as DataPlugin).data__ as { diagnostics: { autoRunOnOpen: boolean } }).diagnostics.autoRunOnOpen = true;
					const keychain = (plugin as unknown as { keychain: { set(id: string, value: string): Promise<unknown> } })
						.keychain;
					await keychain.set('first-id', 'secret-value');
				} finally {
					setSecret.mockRestore();
				}

				const persisted = (plugin as unknown as DataPlugin).data__ as {
					ai: { fallbackKeys: Record<string, string> };
					diagnostics: { autoRunOnOpen: boolean };
				};
				expect(persisted.diagnostics.autoRunOnOpen).toBe(true);
				expect(persisted.ai.fallbackKeys['first-id']).toMatch(/^sghk1:/);
			});

			it('keeps the in-memory ignore list canonical after a fallback commit', async () => {
				const { app, plugin } = setup({ ai: {}, diagnostics: { autoRunOnOpen: false }, thresholds: {} });
				const setSecret = vi.spyOn(app.secretStorage, 'setSecret').mockImplementation(() => {
					throw new Error('Secure storage is not available.');
				});
				try {
					await plugin.onload();
					// A legacy/hand-edited entry lands through sync after load: the stored
					// pair order is not canonical, and `isIgnored` compares the pair exactly.
					((plugin as unknown as DataPlugin).data__ as { repair?: unknown }).repair = {
						ignoredPairs: [{ pair: 'B.md|A.md', addedAt: 5 }],
					};
					const keychain = (plugin as unknown as { keychain: { set(id: string, value: string): Promise<unknown> } })
						.keychain;
					await keychain.set('first-id', 'secret-value');
				} finally {
					setSecret.mockRestore();
				}

				// The in-memory settings equal what `readSettings` would produce, not the raw file.
				expect(plugin.settings.repair.ignoredPairs).toEqual([
					{ pair: 'A.md|B.md', addedAt: 5 },
				]);
			});

			it('writes nothing for an empty reference', async () => {
				const { plugin } = setup({ ai: {} });
				const save = vi.spyOn(plugin, 'saveData');
				await plugin.onload();
				expect(save).not.toHaveBeenCalled();
			});

			it('leaves a resolving reference untouched', async () => {
				const { app, plugin } = setup({ ai: { apiKeySecretId: 'user-key-1' } });
				app.secretStorage.setSecret('user-key-1', 'stored-value');
				await plugin.onload();
				const persisted = (plugin as unknown as DataPlugin).data__ as { ai: { apiKeySecretId: string } };
				expect(persisted.ai.apiKeySecretId).toBe('user-key-1');
				expect(app.secretStorage.getSecret('user-key-1')).toBe('stored-value');
			});

			it('never overwrites a key migrated on the same load', async () => {
				const { app, plugin } = setup({
					ai: { apiKey: 'sk-primary-wins', apiKeySecretId: 'sk-legacy-ref' },
				});
				await plugin.onload();
				expect(app.secretStorage.getSecret(AI_PROVIDER_KEY_ID)).toBe('sk-primary-wins');
				const persisted = (plugin as unknown as DataPlugin).data__ as { ai: { apiKeySecretId: string } };
				expect(persisted.ai.apiKeySecretId).toBe(AI_PROVIDER_KEY_ID);
				const serialized = JSON.stringify(persisted);
				expect(serialized).not.toContain('sk-primary-wins');
				expect(serialized).not.toContain('sk-legacy-ref');
			});
		});
	});

	describe('learned weight writes', () => {
		it('serializes concurrent records so no increment is lost', async () => {
			const app = App.createConfigured__({ files: {} });
			const plugin = new SemanticGraphHealerPlugin(app, createManifest());
			type DataPlugin = Plugin & { data__: unknown };
			(plugin as unknown as DataPlugin).data__ = {};
			await plugin.onload();
			const saves: { release: () => void }[] = [];
			const host = plugin as unknown as Record<string, unknown>;
			host['saveData'] = async (data: unknown) => {
				await new Promise<void>((resolve) => saves.push({ release: resolve }));
				(plugin as unknown as DataPlugin).data__ = data;
			};
			host['loadData'] = async () => (plugin as unknown as DataPlugin).data__;
			const record = (
				plugin as unknown as {
					recordLearnedWeight(kind: string, direction: string): Promise<void>;
				}
			).recordLearnedWeight.bind(plugin);
			const first = record('add-reciprocal', 'accepted');
			const second = record('add-reciprocal', 'accepted');
			for (let i = 0; i < 20; i += 1) {
				await new Promise((resolve) => window.setTimeout(resolve, 0));
				saves.shift()?.release();
			}
			await Promise.all([first, second]);
			const persisted = (plugin as unknown as DataPlugin).data__ as {
				repair: { learnedWeights: Record<string, number> };
			};
			expect(persisted.repair.learnedWeights['add-reciprocal']).toBeCloseTo(1.21);
		});
	});

	describe('lifecycle ordering', () => {
		it('registers every event inside onLayoutReady', async () => {
			const app = App.createConfigured__({ files: {} });
			const manifest = {
				id: 'semantic-graph-healer',
				name: 'Semantic Graph Healer',
				version: '1.0.0',
				minAppVersion: '1.13.2',
				description: 'Diagnoses and repairs structural problems in large Obsidian knowledge graphs',
				author: 'lostpeanut09',
			};
			const plugin = new SemanticGraphHealerPlugin(app, manifest);
			await plugin.onload();

			// (a) A real mutation BEFORE layout-ready: no handler is registered yet, so the
			// dirty-set must stay empty. Registering at onload would capture this (Pitfall P9).
			app.vault.createSync__('notes/before-layout.md', '');
			expect(plugin.metadataSource.dirtyPaths.size).toBe(0);

			// (b) setLayoutReady__ runs only queued callbacks — it fires no `create` event.
			// The create burst from createConfigured__ happened during App construction, before
			// the plugin object existed. The set must still be empty immediately afterward.
			app.workspace.setLayoutReady__();
			expect(plugin.metadataSource.dirtyPaths.size).toBe(0);

			// (c) Only a real mutation fired AFTER layout-ready may be captured.
			app.vault.createSync__('notes/after-layout.md', '');
			expect(plugin.metadataSource.dirtyPaths.size).toBeGreaterThan(0);
			expect(plugin.metadataSource.dirtyPaths.has('notes/after-layout.md')).toBe(true);
		});
	});

	describe('onunload', () => {
		it('does not throw', () => {
			const plugin = makePlugin();
			expect(() => plugin.onunload()).not.toThrow();
		});
	});

	describe('index pipeline lifecycle', () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		/** Builds a plugin over a fresh mock app; `data` seeds `data.json` before onload. */
		const setup = (data?: unknown) => {
			const app = App.createConfigured__({ files: {} });
			const plugin = new SemanticGraphHealerPlugin(app, createManifest());
			if (data !== undefined) {
				// `data__` is mock-only, so it is absent from the real `obsidian` Plugin typings.
				(plugin as unknown as { data__: unknown }).data__ = data;
			}
			return { app, plugin };
		};

		/** Deletes the per-vault database so one run's persisted rows cannot leak into another. */
		async function deleteDb(name: string): Promise<void> {
			await new Promise<void>((resolve, reject) => {
				const request = indexedDB.deleteDatabase(name);
				request.onsuccess = () => resolve();
				request.onerror = () => reject(new Error(request.error?.message ?? 'deleteDatabase failed'));
			});
		}

		it('registers the apply-all command via addCommand', async () => {
			const { plugin } = setup({ thresholds: { persistIndex: false } });
			const addCommand = vi.spyOn(plugin, 'addCommand');

			await plugin.onload();

			expect(addCommand).toHaveBeenCalledWith(expect.objectContaining({ id: 'sgh-apply-all' }));
		});

		it('constructs the refresh scheduler beside the repair pipeline and disposes it on unload', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			const run = vi.spyOn(DetectionService.prototype, 'run');

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.refreshScheduler).not.toBeNull());
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			const scheduler = plugin.refreshScheduler;
			expect(scheduler).not.toBeNull();
			const dispose = vi.spyOn(scheduler as NonNullable<typeof scheduler>, 'dispose');

			// A post-execution report arms the debounce; unload must drop it.
			plugin.repairService.dispatchEvent(
				new CustomEvent(REPAIR_REPORT_EVENT, {
					detail: { batchId: 'batch-1', state: 'applied', files: [] },
				}),
			);
			plugin.onunload();
			expect(dispose).toHaveBeenCalledTimes(1);

			await new Promise((resolve) => window.setTimeout(resolve, 600));
			expect(run).not.toHaveBeenCalled();

			// Later reports are inert after dispose.
			plugin.repairService.dispatchEvent(
				new CustomEvent(REPAIR_REPORT_EVENT, {
					detail: { batchId: 'batch-2', state: 'applied', files: [] },
				}),
			);
			await new Promise((resolve) => window.setTimeout(resolve, 600));
			expect(run).not.toHaveBeenCalled();
		});

		it('starts the index only after layout ready and reports disabled persistence', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			const start = vi.spyOn(VaultIndexService.prototype, 'start');

			await plugin.onload();
			expect(start).not.toHaveBeenCalled();

			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
			await vi.waitFor(() => expect(plugin.indexService.getIndexState().analyzedAt).not.toBeNull());
			expect(plugin.indexService.getIndexState().persistence).toBe('disabled');
		});

		it('opens the per-vault database when persistence is enabled', async () => {
			const dbName = vaultDbName('/mock-vault', Platform.isWin);
			await deleteDb(dbName);
			const { app, plugin } = setup();

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.indexService?.getIndexState().analyzedAt).not.toBeNull());
			expect(plugin.indexService.getIndexState().persistence).toBe('active');
		});

		it('forwards vault events to index invalidation', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.indexService).toBeDefined());

			const invalidate = vi.spyOn(VaultIndexService.prototype, 'invalidate');
			const file = app.vault.createSync__('notes/event.md', '');
			invalidate.mockClear();

			app.vault.trigger('modify', file);
			app.vault.trigger('delete', file);
			app.vault.trigger('rename', file, 'notes/old.md');

			expect(invalidate.mock.calls.map(([path]) => path)).toEqual([
				'notes/event.md',
				'notes/event.md',
				'notes/old.md',
				'notes/event.md',
			]);
		});

		it('forwards state and progress to the workspace and switches to worker mode', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false, workerThreshold: 0 } });
			const trigger = vi.spyOn(app.workspace, 'trigger');

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.indexService?.getIndexState().analyzedAt).not.toBeNull());

			expect(plugin.indexService.getIndexState().workerMode).toBe('worker');
			const names = trigger.mock.calls.map(([name]) => name);
			expect(names).toContain(INDEX_STATE_EVENT);
			expect(names).toContain(INDEX_PROGRESS_EVENT);
		});

		it('reports the real note count in the one-time worker notice', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false, workerThreshold: 0 } });
			app.vault.createSync__('notes/one.md', '');
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');

			await plugin.onload();
			app.workspace.setLayoutReady__();

			await vi.waitFor(() => expect(notice).toHaveBeenCalled());
			// The repair pipeline also notifies (session-only undo without persistence), so the
			// worker-mode Notice is located by its text instead of assuming it is the first one.
			const messages = notice.mock.calls.map(([message]) =>
				typeof message === 'string' ? message : (message.textContent ?? ''),
			);
			expect(messages.some((message) => message.includes('(1 notes)'))).toBe(true);
		});

		it('disposes the worker exactly once through the registered cleanup on unload', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			const dispose = vi.spyOn(WorkerHost.prototype, 'dispose');

			plugin.load();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.indexService?.getIndexState().analyzedAt).not.toBeNull());

			expect(() => plugin.unload()).not.toThrow();
			expect(dispose).toHaveBeenCalledTimes(1);
		});

		it('closes the index database on unload once the flush settles', async () => {
			const dbName = vaultDbName('/mock-vault', Platform.isWin);
			await deleteDb(dbName);
			const { app, plugin } = setup();
			const close = vi.spyOn(IndexedDbIndex.prototype, 'close');

			plugin.load();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.indexService?.getIndexState().analyzedAt).not.toBeNull());

			expect(() => plugin.unload()).not.toThrow();
			await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
		});

		it('never throws from onunload when the flush fails', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.indexService).toBeDefined());

			vi.spyOn(VaultIndexService.prototype, 'flush').mockImplementation(() => {
				throw new Error('storage gone');
			});

			expect(() => plugin.onunload()).not.toThrow();
		});

		it('still closes the index database when the flush rejects', async () => {
			const dbName = vaultDbName('/mock-vault', Platform.isWin);
			await deleteDb(dbName);
			const { app, plugin } = setup();
			const close = vi.spyOn(IndexedDbIndex.prototype, 'close');

			plugin.load();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.indexService?.getIndexState().analyzedAt).not.toBeNull());

			vi.spyOn(VaultIndexService.prototype, 'flush').mockRejectedValue(new Error('storage gone'));

			// T-04-32: the rejection is observed by the registered catch chain, never unhandled.
			expect(() => plugin.unload()).not.toThrow();
			await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
		});

		it('logs a failing index pass instead of leaving an unhandled rejection', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			const error = vi.spyOn(HealerLogger.prototype, 'error');
			vi.spyOn(VaultIndexService.prototype, 'start').mockRejectedValueOnce(new Error('boom'));

			await plugin.onload();
			app.workspace.setLayoutReady__();

			await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('boom')));
		});
	});

	describe('startup pipeline guard and analysis transport', () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		const setup = (data?: unknown, files: Record<string, string> = {}) => {
			const app = App.createConfigured__({ files });
			const plugin = new SemanticGraphHealerPlugin(app, createManifest());
			if (data !== undefined) {
				(plugin as unknown as { data__: unknown }).data__ = data;
			}
			return { app, plugin };
		};

		/** The private setup step, overridden to reject without touching the real pipeline. */
		type PipelineHost = { setupIndexPipeline(): Promise<void> };
		const failPipeline = (plugin: SemanticGraphHealerPlugin) =>
			vi
				.spyOn(plugin as unknown as PipelineHost, 'setupIndexPipeline')
				.mockRejectedValue(new Error('pipeline boom'));

		/** The private detection service, observed without widening production types. */
		const detectionOf = (plugin: SemanticGraphHealerPlugin): DetectionService | null =>
			(plugin as unknown as { detectionService: DetectionService | null }).detectionService;

		const noticeMessages = (notice: { mock: { calls: [DocumentFragment | string, number?][] } }) =>
			notice.mock.calls.map(([message]) =>
				typeof message === 'string' ? message : (message.textContent ?? ''),
			);

		it('contains a setup rejection with one logged error and one degraded Notice', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			const error = vi.spyOn(HealerLogger.prototype, 'error');
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
			failPipeline(plugin);

			await plugin.onload();
			app.workspace.setLayoutReady__();

			await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('pipeline boom')));
			const degraded = noticeMessages(notice).filter((message) => message.includes('unavailable this session'));
			expect(degraded).toHaveLength(1);
		});

		it('keeps the plugin answering after a setup failure', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			const addCommand = vi.spyOn(plugin, 'addCommand');
			const addSettingTab = vi.spyOn(plugin, 'addSettingTab');
			failPipeline(plugin);

			await plugin.onload();
			app.workspace.setLayoutReady__();
			// One macrotask turn: the contained rejection has settled by now.
			await new Promise((resolve) => window.setTimeout(resolve, 20));

			// The containment itself (one log line, one degraded Notice) is asserted
			// by the sibling test. This harness surfaces no unhandledRejection event
			// to process or window listeners, so asserting on one would be a false
			// green (13.1-01-SUMMARY); what is observable here is that load
			// completed and the plugin still registered its surfaces.
			expect(addCommand).toHaveBeenCalled();
			expect(addSettingTab).toHaveBeenCalled();
		});

		it('shows no failure Notice when the pipeline starts normally', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(detectionOf(plugin)).not.toBeNull());

			const degraded = noticeMessages(notice).filter((message) => message.includes('unavailable this session'));
			expect(degraded).toEqual([]);
		});

		it('forwards the analysis report onto the stable dashboard bus', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(detectionOf(plugin)).not.toBeNull());
			const detection = detectionOf(plugin);
			if (detection === null) return;

			const bus = (plugin as unknown as { reportBus: EventTarget }).reportBus;
			const received: unknown[] = [];
			bus.addEventListener(ANALYSIS_REPORT_EVENT, (event) =>
				received.push((event as CustomEvent).detail),
			);
			const report = { marker: 'analysis' } as never;
			detection.dispatchEvent(new CustomEvent(ANALYSIS_REPORT_EVENT, { detail: report }));

			expect(received).toEqual([report]);
		});

		it('fills the analysis table PageRank column from a real analysis run through the dashboard factory', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } }, MOCK_VAULT_FILES);
			const registerSpy = vi.spyOn(plugin, 'registerView');
			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

			const factory = registerSpy.mock.calls.find(([type]) => type === DASHBOARD_VIEW_TYPE)?.[1];
			expect(factory).toBeDefined();
			const view = (factory as (leaf: WorkspaceLeaf) => DashboardView)(new MockLeaf(app));
			await view.onOpen();

			expect((await plugin.automation.runAnalysis()).ok).toBe(true);
			flushSync();

			view.contentEl.querySelector<HTMLButtonElement>('[data-tab="analysis"]')?.click();
			flushSync();

			const cells = Array.from(view.contentEl.querySelectorAll('td[data-field="pageRank"]'));
			expect(cells.length).toBeGreaterThan(0);
			expect(cells.some((cell) => /^\d/u.test(cell.textContent ?? ''))).toBe(true);
		});
	});

	describe('repair pipeline lifecycle', () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		/** Builds a plugin over a fresh mock app; `data` seeds `data.json` before onload. */
		const setup = (data?: unknown, files: Record<string, string> = {}) => {
			const app = App.createConfigured__({ files });
			const plugin = new SemanticGraphHealerPlugin(app, createManifest());
			if (data !== undefined) {
				(plugin as unknown as { data__: unknown }).data__ = data;
			}
			return { app, plugin };
		};

		/** Deletes the per-vault database so one run's persisted rows cannot leak into another. */
		async function deleteDb(name: string): Promise<void> {
			await new Promise<void>((resolve, reject) => {
				const request = indexedDB.deleteDatabase(name);
				request.onsuccess = () => resolve();
				request.onerror = () => reject(new Error(request.error?.message ?? 'deleteDatabase failed'));
			});
		}

		it('opens the repair database beside the index database when persistence is enabled', async () => {
			const dbName = repairDbName('/mock-vault', Platform.isWin);
			await deleteDb(dbName);
			const { app, plugin } = setup();

			await plugin.onload();
			app.workspace.setLayoutReady__();

			await vi.waitFor(() => expect(plugin.repairStore).toBeInstanceOf(MementoStore));
		});

		it('keeps undo session-only and says so when persistence is disabled', async () => {
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

			expect(plugin.repairStore).toBeNull();
			const messages = notice.mock.calls.map(([message]) =>
				typeof message === 'string' ? message : (message.textContent ?? ''),
			);
			expect(messages.some((message) => message.includes('session-only'))).toBe(true);
		});

		it('classifies a prepared batch on start and surfaces it with a notice', async () => {
			const dbName = repairDbName('/mock-vault', Platform.isWin);
			await deleteDb(dbName);
			const seeded = await openRepairDb(dbName);
			expect(seeded).not.toBeNull();
			const before = 'the image a crash interrupted';
			const after = 'the image it never reached';
			await seeded?.prepare({
				batchId: 'crash-1',
				schemaVersion: MEMENTO_SCHEMA_VERSION,
				createdAt: 1,
				lastAccessedAt: 1,
				state: 'prepared',
				reason: { suggestionKind: 'add-reciprocal' },
				files: [
					{ path: 'gone.md', before, after, beforeHash: fnv1aHex(before), afterHash: fnv1aHex(after) },
				],
			});
			seeded?.close();
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
			const { app, plugin } = setup();

			await plugin.onload();
			app.workspace.setLayoutReady__();

			await vi.waitFor(() => {
				const messages = notice.mock.calls.map(([message]) =>
				typeof message === 'string' ? message : (message.textContent ?? ''),
			);
				expect(messages.some((message) => message.includes('Repair recovery'))).toBe(true);
			});
		});

		it('closes the repair database only after the journal flush settles', async () => {
			const dbName = repairDbName('/mock-vault', Platform.isWin);
			await deleteDb(dbName);
			const { app, plugin } = setup();
			plugin.load();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairStore).toBeInstanceOf(MementoStore));

			let release!: () => void;
			const flushed = new Promise<void>((resolve) => {
				release = resolve;
			});
			vi.spyOn(plugin.repairQueue, 'idle').mockReturnValue(flushed);
			const close = vi.spyOn(MementoStore.prototype, 'close');

			plugin.unload();
			expect(close).not.toHaveBeenCalled();

			release();
			await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
		});

		it('canonicalizes a synced ignore list on load: sorted, deduped and capped', async () => {
			const over = Array.from({ length: IGNORE_MAX_PAIRS + 5 }, (_, index) => ({
				pair: `note-${index}.md|x.md`,
				addedAt: index + 1,
			}));
			const { plugin } = setup({
				repair: { ignoredPairs: [{ pair: 'b.md|a.md', addedAt: 999_999 }, ...over] },
			});

			await plugin.onload();

			const pairs = plugin.settings.repair.ignoredPairs;
			expect(pairs).toHaveLength(IGNORE_MAX_PAIRS);
			const keys = pairs.map((entry) => entry.pair);
			expect(keys).toEqual([...keys].sort());
			expect(keys).toContain('a.md|b.md');
			// The cap really ran at load: the oldest entries were evicted.
			expect(keys).not.toContain('note-0.md|x.md');
		});

		it('builds the edge provider from metadata edges and the merge, and never takes an index exclusive section', async () => {
			const edgesForPath = vi.spyOn(NativeMetadataSource.prototype, 'edgesForPath');
			const runExclusive = vi.spyOn(VaultIndexService.prototype, 'runExclusive');
			const { app, plugin } = setup(undefined, { 'A.md': '---\nup: "[[B]]"\n---\n\n# A\n' });
			plugin.load();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			runExclusive.mockClear();

			const reviewed = await plugin.repairService.review({
				kind: 'resolve-conflict',
				payload: { note: 'A.md', key: 'up', values: ['B.md'] },
			});

			expect(reviewed.ok).toBe(false);
			expect(edgesForPath).toHaveBeenCalledWith('A.md');
			expect(vi.mocked(mergeEdges)).toHaveBeenCalled();

			const applied = await plugin.repairService.apply(
				{
					id: 'plan-wired',
					batchId: 'batch-wired',
					reason: { suggestionKind: 'add-reciprocal' },
					steps: [{ kind: 'append-link', file: 'A.md', linktext: 'B' }],
				},
				{ confirmedByUser: true, planId: 'plan-wired' },
			);
			expect(applied.ok).toBe(true);
			expect(runExclusive).not.toHaveBeenCalled();
		});

		it('re-reads data.json when it changes externally', async () => {
			const { plugin } = setup({ ai: { endpoint: 'http://a:1' } });
			await plugin.onload();
			(plugin as unknown as { data__: unknown }).data__ = { ai: { endpoint: 'http://b:2' } };

			await plugin.onExternalSettingsChange();

			expect(plugin.settings.ai.endpoint).toBe('http://b:2');
		});

		it('merges an ignored pair into the raw data.json instead of overwriting a synced change', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			plugin.load();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			(plugin as unknown as { data__: Record<string, unknown> }).data__.repair = {
				ignoredPairs: [{ pair: 'x.md|y.md', addedAt: 5 }],
			};

			const ignored = await plugin.repairService.ignorePair('a.md', 'b.md');

			expect(ignored.ok).toBe(true);
			const persisted = (
				plugin as unknown as { data__: { repair: { ignoredPairs: { pair: string }[] } } }
			).data__;
			expect(persisted.repair.ignoredPairs.map((entry) => entry.pair)).toEqual([
				'a.md|b.md',
				'x.md|y.md',
			]);
		});

		it('keeps both pairs when two ignores race', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			plugin.load();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			const saves: { release: () => void }[] = [];
			const host = plugin as unknown as Record<string, unknown>;
			host['saveData'] = async (data: unknown) => {
				await new Promise<void>((resolve) => saves.push({ release: resolve }));
				(plugin as unknown as { data__: unknown }).data__ = data;
			};
			host['loadData'] = async () => (plugin as unknown as { data__: unknown }).data__;

			const first = plugin.repairService.ignorePair('a.md', 'b.md');
			const second = plugin.repairService.ignorePair('c.md', 'd.md');
			for (let i = 0; i < 20; i += 1) {
				await new Promise((resolve) => window.setTimeout(resolve, 0));
				saves.shift()?.release();
			}
			const [firstResult, secondResult] = await Promise.all([first, second]);

			expect(firstResult.ok && secondResult.ok).toBe(true);
			const persisted = (
				plugin as unknown as { data__: { repair?: { ignoredPairs?: { pair: string }[] } } }
			).data__;
			expect(persisted.repair?.ignoredPairs?.map((entry) => entry.pair)).toEqual([
				'a.md|b.md',
				'c.md|d.md',
			]);
		});

		it('keeps an ignored pair and a concurrently recorded learned weight', async () => {
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });
			plugin.load();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			const saves: { release: () => void }[] = [];
			const host = plugin as unknown as Record<string, unknown>;
			host['saveData'] = async (data: unknown) => {
				await new Promise<void>((resolve) => saves.push({ release: resolve }));
				(plugin as unknown as { data__: unknown }).data__ = data;
			};
			host['loadData'] = async () => (plugin as unknown as { data__: unknown }).data__;
			const record = (
				plugin as unknown as {
					recordLearnedWeight(kind: string, direction: string): Promise<void>;
				}
			).recordLearnedWeight.bind(plugin);

			const ignored = plugin.repairService.ignorePair('a.md', 'b.md');
			const learned = record('add-reciprocal', 'accepted');
			for (let i = 0; i < 20; i += 1) {
				await new Promise((resolve) => window.setTimeout(resolve, 0));
				saves.shift()?.release();
			}
			await Promise.all([ignored, learned]);

			const persisted = (
				plugin as unknown as {
					data__: {
						repair?: { ignoredPairs?: { pair: string }[]; learnedWeights?: Record<string, number> };
					};
				}
			).data__;
			expect(persisted.repair?.ignoredPairs?.map((entry) => entry.pair)).toEqual(['a.md|b.md']);
			expect(persisted.repair?.learnedWeights?.['add-reciprocal']).toBeCloseTo(1.1);
		});
	});

	describe('automation wiring', () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		type AutomationInternals = {
			obsidianProtocolHandlers__: Map<string, (params: Record<string, string>) => unknown>;
			commands__: Map<string, { callback?: () => void }>;
		};

		const setup = (data?: unknown, files: Record<string, string> = {}) => {
			const app = App.createConfigured__({ files });
			const plugin = new SemanticGraphHealerPlugin(app, createManifest());
			if (data !== undefined) {
				(plugin as unknown as { data__: unknown }).data__ = data;
			}
			return { app, plugin };
		};

		const noticeMessages = (spy: {
			readonly mock: { readonly calls: ReadonlyArray<readonly unknown[]> };
		}): string[] =>
			spy.mock.calls.map((args) => {
				const message = args[0];
				return typeof message === 'string'
					? message
					: ((message as { textContent?: string }).textContent ?? '');
			});

		it('exposes the five-method automation facade, registers the sgh handler once and the run-analysis command', async () => {
			const { plugin } = setup({ thresholds: { persistIndex: false } });
			const internals = plugin as unknown as AutomationInternals;

			await plugin.onload();

			expect(typeof plugin.automation).toBe('object');
			expect(Object.keys(plugin.automation).sort()).toEqual([
				'executeBatch',
				'getMetrics',
				'getSuggestions',
				'runAnalysis',
				'undoBatch',
			]);
			expect(internals.obsidianProtocolHandlers__.has('sgh')).toBe(true);
			expect(internals.obsidianProtocolHandlers__.size).toBe(1);
			expect(internals.commands__.has('sgh-run-analysis')).toBe(true);
			expect(internals.commands__.has('sgh-export-analysis-json')).toBe(true);
		});

		it('runs the real detection and analysis passes from sgh-run-analysis with a counted notice', async () => {
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
			const { app, plugin } = setup(
				{ thresholds: { persistIndex: false } },
				MOCK_VAULT_FILES,
			);

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			const internals = plugin as unknown as AutomationInternals;
			const command = internals.commands__.get('sgh-run-analysis');
			expect(command).toBeDefined();

			command?.callback?.();

			await vi.waitFor(() => {
				expect(noticeMessages(notice).some((message) => /Analysis: \d+ notes, \d+ edges/.test(message))).toBe(true);
			});
		});

		it('answers obsidian://sgh?op=metrics with the analysis summary and a typed not_run beforehand', async () => {
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
			const { app, plugin } = setup(
				{ thresholds: { persistIndex: false } },
				MOCK_VAULT_FILES,
			);

			await plugin.onload();
			const internals = plugin as unknown as AutomationInternals;
			const handler = internals.obsidianProtocolHandlers__.get('sgh');
			expect(typeof handler).toBe('function');

			await handler?.({ action: 'sgh', op: 'metrics' });
			expect(noticeMessages(notice).some((message) => message.includes('not_run'))).toBe(true);

			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			const analyzed = await plugin.automation.runAnalysis();
			expect(analyzed.ok).toBe(true);
			notice.mockClear();

			await handler?.({ action: 'sgh', op: 'metrics' });

			await vi.waitFor(() => {
				expect(
					noticeMessages(notice).some(
						(message) =>
							message.includes('detection') &&
							message.includes('analysis') &&
							message.includes('notes') &&
							message.includes('edges'),
					),
				).toBe(true);
			});
		});

		it('writes the export command output under .sgh/analysis.json through the real adapter writer', async () => {
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
			const { app, plugin } = setup(
				{ thresholds: { persistIndex: false } },
				MOCK_VAULT_FILES,
			);

			await plugin.onload();
			const writeSpy = vi.spyOn(app.vault.adapter, 'write');
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			const internals = plugin as unknown as AutomationInternals;
			const command = internals.commands__.get('sgh-export-analysis-json');
			expect(command).toBeDefined();

			command?.callback?.();

			await vi.waitFor(() => {
				expect(
					noticeMessages(notice).some((message) =>
						message.includes('analysis exported to .sgh/analysis.json'),
					),
				).toBe(true);
			});
			expect(writeSpy).toHaveBeenCalledTimes(1);
			expect(writeSpy.mock.calls[0]?.[0]).toBe('.sgh/analysis.json');
			const written = await app.vault.adapter.read('.sgh/analysis.json');
			const parsed = JSON.parse(written) as { summary?: { notes?: number } };
			expect(typeof parsed.summary?.notes).toBe('number');
		});

		it('not-ready export command produces a typed Notice with zero writes', async () => {
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
			const { app, plugin } = setup({ thresholds: { persistIndex: false } });

			await plugin.onload();
			const writeSpy = vi.spyOn(app.vault.adapter, 'write');
			const internals = plugin as unknown as AutomationInternals;
			const command = internals.commands__.get('sgh-export-analysis-json');
			expect(command).toBeDefined();

			command?.callback?.();

			await vi.waitFor(() => {
				expect(
					noticeMessages(notice).some((message) => message.includes('export failed (vault)')),
				).toBe(true);
			});
			expect(writeSpy).not.toHaveBeenCalled();
		});
	});

	describe('optional integration wiring', () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		interface PluginsMock {
			registerPlugin__(id: string, plugin: unknown): void;
			plugins: Record<string, unknown>;
			manifests: Record<string, unknown>;
		}
		const pluginsOf = (app: App): PluginsMock =>
			(app as unknown as { plugins: PluginsMock }).plugins;

		const setup = (files: Record<string, string> = MOCK_VAULT_FILES) => {
			const app = App.createConfigured__({ files });
			const plugin = new SemanticGraphHealerPlugin(app, createManifest());
			(plugin as unknown as { data__: unknown }).data__ = { thresholds: { persistIndex: false } };
			return { app, plugin };
		};

		const boot = async (files?: Record<string, string>) => {
			const context = setup(files);
			// `load()` marks the plugin component loaded so `unload()` runs the
			// registered cleanups later; `onload` itself is awaited through waitFor.
			context.plugin.load();
			context.app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(context.plugin.repairService).toBeDefined());
			return context;
		};

		/** JSON clone that drops every wall-clock field so two runs compare by content. */
		const withoutTimestamps = (value: unknown): unknown =>
			JSON.parse(
				JSON.stringify(value, (key: string, entry: unknown): unknown =>
					key === 'generatedAt' || key === 'analyzedAt' ? undefined : entry,
				),
			) as unknown;

		/** The plugin's private detection service, observed without widening production types. */
		const detectionOf = (plugin: SemanticGraphHealerPlugin): DetectionService => {
			const internals = plugin as unknown as { detectionService: DetectionService | null };
			if (internals.detectionService === null) throw new Error('detection not ready');
			return internals.detectionService;
		};

		it('keeps every adapter null and routes the pipeline through the composite when no optional plugin exists', async () => {
			const { plugin } = await boot();
			expect(plugin.datacoreAdapter).toBeNull();
			expect(plugin.smartConnectionsAdapter).toBeNull();
			expect(plugin.breadcrumbsAdapter).toBeNull();
			const source = plugin.integrationSource;
			expect(source).not.toBeNull();
			if (source === null) return;

			const nativeEdges = vi.spyOn(NativeMetadataSource.prototype, 'edgesForPath');
			expect(source.edgesForPath('notes/alpha.md')).toEqual(
				plugin.metadataSource.edgesForPath('notes/alpha.md'),
			);
			expect(nativeEdges).toHaveBeenCalledWith('notes/alpha.md');

			const internals = plugin as unknown as { obsidianProtocolHandlers__: Map<string, unknown> };
			expect(internals.obsidianProtocolHandlers__.has('sgh')).toBe(true);
			expect(plugin.automation).toBeDefined();
			expect((await plugin.automation.runAnalysis()).ok).toBe(true);
		});

		it('constructs each adapter through the matrix only when api-ready and keeps Datacore/Smart Connections capability-only', async () => {
			const datacore = createDatacoreFake();
			const smart = createSmartConnectionsFakePlugin();
			const breadcrumbs = createBreadcrumbsFake();
			const { app, plugin } = setup();
			pluginsOf(app).registerPlugin__('datacore', datacore);
			pluginsOf(app).registerPlugin__('smart-connections', smart);
			pluginsOf(app).registerPlugin__('breadcrumbs', breadcrumbs.plugin);

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

			expect(plugin.datacoreAdapter).not.toBeNull();
			expect(plugin.smartConnectionsAdapter).not.toBeNull();
			expect(plugin.breadcrumbsAdapter).not.toBeNull();

			expect((await plugin.automation.runAnalysis()).ok).toBe(true);
			// Deliberate capability-only surfaces: the core pipeline never reads them.
			expect(datacore.pageCalls).toEqual([]);
			expect(datacore.tryQueryCalls).toEqual([]);
			expect(smart.env.calls).toEqual([]);
		});

		it('keeps the adapter fields null for invalid versions and never throws when adapter construction fails', async () => {
			const { app, plugin } = setup();
			pluginsOf(app).registerPlugin__('datacore', createDatacoreFake());
			pluginsOf(app).registerPlugin__('smart-connections', {
				manifest: { id: 'smart-connections', name: 'Smart Connections', version: '4.7.2' },
				api: {},
			});
			pluginsOf(app).registerPlugin__('breadcrumbs', {
				manifest: { id: 'breadcrumbs', name: 'Breadcrumbs', version: '3.9.0' },
				api: { get_neighbours: () => undefined },
			});
			const warn = vi.spyOn(HealerLogger.prototype, 'warn');
			const pluginFor = vi
				.spyOn(CapabilityMatrix.prototype, 'pluginFor')
				.mockImplementation(() => {
					throw new Error('hostile registry getter');
				});

			await plugin.onload();
			expect(() => app.workspace.setLayoutReady__()).not.toThrow();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			pluginFor.mockRestore();

			expect(plugin.datacoreAdapter).toBeNull();
			expect(plugin.smartConnectionsAdapter).toBeNull();
			expect(plugin.breadcrumbsAdapter).toBeNull();
			// The composite is still built, so the pipeline keeps one source.
			expect(plugin.integrationSource).not.toBeNull();
			expect(warn.mock.calls.some(([message]) => message.includes('Integration'))).toBe(true);
			expect((await plugin.automation.runAnalysis()).ok).toBe(true);
		});

		it('feeds index, detection and repair reads through the composite and contributes Breadcrumbs edges after invalidation', async () => {
			const breadcrumbs = createBreadcrumbsFake({
				edges: [
					{
						edgeType: 'up',
						sourcePath: 'notes/alpha.md',
						targetPath: 'notes/beta.md',
						explicit: false,
						round: 1,
					},
				],
			});
			const { app, plugin } = setup();
			pluginsOf(app).registerPlugin__('breadcrumbs', breadcrumbs.plugin);

			await plugin.onload();
			expect(plugin.integrationSource).toBeNull();
			app.workspace.setLayoutReady__();
			const composite = plugin.integrationSource;
			expect(composite).not.toBeNull();
			if (composite === null) return;

			const edgesRead = vi.spyOn(composite, 'edgesForPath');
			const invalidate = vi.spyOn(plugin.indexService, 'invalidate');
			await vi.waitFor(() =>
				expect(plugin.indexService.getIndexState().analyzedAt).not.toBeNull(),
			);
			// VaultIndexService reads every path through the composite.
			expect(edgesRead).toHaveBeenCalled();
			await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith('notes/alpha.md'));

			const merged = composite.edgesForPath('notes/alpha.md');
			expect(merged.ok).toBe(true);
			if (merged.ok) {
				expect(
					merged.value.some(
						(entry) => entry.provenance === 'integration' && entry.provenanceKey === 'up',
					),
				).toBe(true);
			}

			edgesRead.mockClear();
			const factsRead = vi.spyOn(composite, 'factsForPath');
			await plugin.automation.runAnalysis();
			// DetectionService reads facts through the same composite.
			expect(factsRead).toHaveBeenCalled();

			edgesRead.mockClear();
			await plugin.repairService.review({
				kind: 'resolve-conflict',
				payload: { note: 'notes/alpha.md', key: 'up', values: ['notes/beta.md'] },
			});
			// Repair metadata/edges resolve through the composite fallback too.
			expect(edgesRead).toHaveBeenCalledWith('notes/alpha.md');
		});

		it('shares one Breadcrumbs breaker so an open circuit purges cached adapter edges (HI-01)', async () => {
			const breadcrumbs = createBreadcrumbsFake({
				edges: [
					{
						edgeType: 'up',
						sourcePath: 'notes/alpha.md',
						targetPath: 'notes/beta.md',
						explicit: false,
						round: 1,
					},
				],
			});
			const { app, plugin } = setup();
			pluginsOf(app).registerPlugin__('breadcrumbs', breadcrumbs.plugin);
			await plugin.onload();
			app.workspace.setLayoutReady__();
			const composite = plugin.integrationSource;
			const adapter = plugin.breadcrumbsAdapter;
			expect(composite).not.toBeNull();
			expect(adapter).not.toBeNull();
			if (composite === null || adapter === null) return;
			await vi.waitFor(() =>
				expect(plugin.indexService.getIndexState().analyzedAt).not.toBeNull(),
			);

			const cached = composite.edgesForPath('notes/alpha.md');
			expect(
				cached.ok &&
					cached.value.some(
						(entry) => entry.provenance === 'integration' && entry.provenanceKey === 'up',
					),
			).toBe(true);

			// Two failing adapter reads open the breaker through the adapter alone.
			// The composite must observe the SAME instance and drop its cache.
			breadcrumbs.api.get_neighbours = () => {
				throw new Error('boom');
			};
			await adapter.edgesForPath('notes/beta.md');
			await adapter.edgesForPath('notes/gamma.md');

			const afterOpen = composite.edgesForPath('notes/alpha.md');
			expect(
				afterOpen.ok &&
					afterOpen.value.some((entry) => entry.provenance === 'integration'),
			).toBe(false);
		});

		it('wires Breadcrumbs field groups so a custom label resolves to a canonical direction (ME-05)', async () => {
			const breadcrumbs = createBreadcrumbsFake({
				edges: [
					{
						edgeType: 'custom-down',
						sourcePath: 'notes/alpha.md',
						targetPath: 'notes/beta.md',
						explicit: false,
						round: 1,
					},
				],
				fieldGroups: [{ label: 'downs', fields: ['custom-down'] }],
			});
			const { app, plugin } = setup();
			pluginsOf(app).registerPlugin__('breadcrumbs', breadcrumbs.plugin);
			await plugin.onload();
			app.workspace.setLayoutReady__();
			const composite = plugin.integrationSource;
			expect(composite).not.toBeNull();
			if (composite === null) return;
			await vi.waitFor(() =>
				expect(plugin.indexService.getIndexState().analyzedAt).not.toBeNull(),
			);

			const edges = composite.edgesForPath('notes/alpha.md');
			expect(
				edges.ok &&
					edges.value.some(
						(entry) =>
							entry.provenance === 'integration' && entry.provenanceKey === 'down',
					),
			).toBe(true);
		});

		it('leaves detection and analysis baseline-identical with a faulty Breadcrumbs surface', async () => {
			const baseline = await boot();
			const baselineAnalysis = await baseline.plugin.automation.runAnalysis();
			const baselineReport = detectionOf(baseline.plugin).getLastReport();

			let calls = 0;
			const faulty = {
				manifest: { id: 'breadcrumbs', name: 'Breadcrumbs', version: '4.23.0' },
				api: {
					get_neighbours: () => {
						calls += 1;
						throw new Error('boom');
					},
					fields: [],
					field_groups: [],
				},
			};
			const { app, plugin } = setup();
			pluginsOf(app).registerPlugin__('breadcrumbs', faulty);
			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			const analyzed = await plugin.automation.runAnalysis();
			await plugin.integrationSource?.whenIdle();

			expect(withoutTimestamps(analyzed)).toEqual(withoutTimestamps(baselineAnalysis));
			const report = detectionOf(plugin).getLastReport();
			expect(report).not.toBeNull();
			if (report === null || baselineReport === null) return;
			expect(withoutTimestamps(report)).toEqual(withoutTimestamps(baselineReport));
			expect(calls).toBeGreaterThan(0);
		});

		it('wraps the vault adapter read-only for Smart Connections and normalizes listing paths', async () => {
			const smart = createSmartConnectionsFakePlugin({
				findConnections: () => {
					throw new Error('env boom');
				},
				search: () => {
					throw new Error('env boom');
				},
				find: () => {
					throw new Error('env boom');
				},
			});
			const { app, plugin } = setup();
			pluginsOf(app).registerPlugin__('smart-connections', smart);
			const adapter = app.vault.adapter;
			const calls: string[] = [];
			vi.spyOn(adapter, 'exists').mockImplementation(async (path) => {
				calls.push(`exists:${path}`);
				return path === '.smart-env';
			});
			vi.spyOn(adapter, 'list').mockImplementation(async (path) => {
				calls.push(`list:${path}`);
				return path === '.smart-env'
					? { files: ['smart_sources.ajson'], folders: [] }
					: { files: [], folders: [] };
			});
			vi.spyOn(adapter, 'stat').mockImplementation(async (path) => {
				calls.push(`stat:${path}`);
				return { size: 10, ctime: 0, mtime: 0, type: 'file' };
			});
			vi.spyOn(adapter, 'read').mockImplementation(async (path) => {
				calls.push(`read:${path}`);
				return JSON.stringify({
					'notes/alpha.md': { embeddings: { 'model-1': { vec: [1, 0] } } },
				});
			});
			const write = vi.spyOn(adapter, 'write');
			const mkdir = vi.spyOn(adapter, 'mkdir');

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			const smartAdapter = plugin.smartConnectionsAdapter;
			expect(smartAdapter).not.toBeNull();
			if (smartAdapter === null) return;

			const result = await smartAdapter.findSimilar('notes/alpha.md');
			expect(result.ok).toBe(true);
			// Only exists/stat/list/read, with list entries normalized to full paths.
			expect(calls).toEqual([
				'exists:.smart-env',
				'list:.smart-env',
				'stat:.smart-env/smart_sources.ajson',
				'read:.smart-env/smart_sources.ajson',
			]);
			expect(write).not.toHaveBeenCalled();
			expect(mkdir).not.toHaveBeenCalled();
		});

		it('treats an unreadable stat size as invalid instead of empty (LO-08)', async () => {
			const smart = createSmartConnectionsFakePlugin({
				findConnections: () => {
					throw new Error('env boom');
				},
				search: () => {
					throw new Error('env boom');
				},
				find: () => {
					throw new Error('env boom');
				},
			});
			const { app, plugin } = setup();
			pluginsOf(app).registerPlugin__('smart-connections', smart);
			const adapter = app.vault.adapter;
			const read = vi.spyOn(adapter, 'read');
			vi.spyOn(adapter, 'exists').mockImplementation(async () => true);
			vi.spyOn(adapter, 'list').mockImplementation(async () => ({
				files: ['smart_sources.ajson'],
				folders: [],
			}));
			vi.spyOn(adapter, 'stat').mockImplementation(async () => ({
				size: Number.NaN,
				ctime: 0,
				mtime: 0,
				type: 'file',
			}));

			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
			const smartAdapter = plugin.smartConnectionsAdapter;
			expect(smartAdapter).not.toBeNull();
			if (smartAdapter === null) return;

			const result = await smartAdapter.findSimilar('notes/alpha.md');
			expect(result.ok).toBe(false);
			expect(read).not.toHaveBeenCalled();
		});

		it('constructs the Smart Connections adapter for the hidden-vector fallback when the deep probe fails (LO-01)', async () => {
			const { app, plugin } = setup();
			pluginsOf(app).registerPlugin__('smart-connections', {
				manifest: { id: 'smart-connections', name: 'Smart Connections', version: '4.7.2' },
				env: {},
			});
			await plugin.onload();
			app.workspace.setLayoutReady__();
			expect(plugin.smartConnectionsAdapter).not.toBeNull();
		});

		it('attaches the hidden-vector fallback from .smart-env alone, without the plugin (LO-01)', async () => {
			const { app, plugin } = setup();
			vi.spyOn(app.vault.adapter, 'exists').mockImplementation(async (path) => path === '.smart-env');
			await plugin.onload();
			app.workspace.setLayoutReady__();
			await vi.waitFor(() => expect(plugin.smartConnectionsAdapter).not.toBeNull());
		});

		it('disposes the composite through the registered cleanup on unload', async () => {
			const { plugin } = await boot();
			const composite = plugin.integrationSource;
			expect(composite).not.toBeNull();
			if (composite === null) return;
			const dispose = vi.spyOn(composite, 'dispose');
			expect(() => plugin.unload()).not.toThrow();
			expect(dispose).toHaveBeenCalledTimes(1);
		});
	});
});

/**
 * The mock leaf is constructed with its app (the public typings declare a
 * no-arg constructor because Obsidian creates leaves itself); cast once.
 */
const MockLeaf = WorkspaceLeaf as unknown as new (app: App) => WorkspaceLeaf;

/** One analysis MOC suggestion: the planner's typed payload plus its ranking fields. */
const mocSuggestion: MocSuggestion = {
	community: 7,
	members: ['moc-members/Alpha.md', 'moc-members/Beta.md'],
	totalMembers: 2,
	suggestedTitle: 'MOC - Topic',
	score: 0.75,
	suggestion: {
		kind: 'create-moc',
		payload: {
			community: 7,
			title: 'MOC - Topic',
			members: ['moc-members/Alpha.md', 'moc-members/Beta.md'],
		},
	},
};

describe('MOC creation from the dashboard', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const setup = () => {
		const app = App.createConfigured__({ files: {} });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		(plugin as unknown as { data__: unknown }).data__ = {
			thresholds: { persistIndex: false },
		};
		return { app, plugin };
	};

	/** The factory main registered for the dashboard view type. */
	const dashboardFactory = (registerSpy: {
		mock: { calls: [string, unknown][] };
	}): ((leaf: WorkspaceLeaf) => DashboardView) => {
		const factory = registerSpy.mock.calls.find(([type]) => type === DASHBOARD_VIEW_TYPE)?.[1];
		expect(factory).toBeDefined();
		return factory as (leaf: WorkspaceLeaf) => DashboardView;
	};

	it('creates the MOC from a dashboard row through review, the confirmation token and the gated apply', async () => {
		const { app, plugin } = setup();
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();
		app.workspace.setLayoutReady__();
		await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

		const view = dashboardFactory(registerSpy)(new MockLeaf(app));
		await view.onOpen();

		const service = plugin.repairService;
		const review = vi.spyOn(service, 'review');
		const apply = vi.spyOn(service, 'apply');
		const confirm = vi
			.spyOn(RepairConfirmationModal.prototype, 'confirm')
			.mockImplementation(async (summary) => ({
				confirmedByUser: true,
				planId: summary.planId,
			}));

		const bus = (plugin as unknown as { reportBus: EventTarget }).reportBus;
		bus.dispatchEvent(
			new CustomEvent(ANALYSIS_REPORT_EVENT, {
				detail: { mocSuggestions: [mocSuggestion] } as unknown as AnalysisReport,
			}),
		);
		flushSync();

		const create = view.contentEl.querySelector<HTMLButtonElement>('.sgh-dashboard-moc-create');
		expect(create).not.toBeNull();
		create?.click();

		await vi.waitFor(() => expect(app.vault.getFileByPath('MOC - Topic.md')).not.toBeNull());
		const file = app.vault.getFileByPath('MOC - Topic.md');
		if (file !== null) {
			// The planner's deterministic output: heading plus one link line per member.
			expect(await app.vault.read(file)).toBe(
				'# MOC - Topic\n- [[moc-members/Alpha]]\n- [[moc-members/Beta]]\n',
			);
		}

		expect(review).toHaveBeenCalledTimes(1);
		expect(review.mock.calls[0]?.[0]).toEqual(mocSuggestion.suggestion);
		expect(confirm).toHaveBeenCalledTimes(1);
		// The MOC path renames the summary it confirms, never forks the flow.
		expect(confirm.mock.calls[0]?.[0]?.title).toContain('MOC');
		expect(apply).toHaveBeenCalledTimes(1);
		expect(apply.mock.calls[0]?.[0]?.id).toBe(confirm.mock.calls[0]?.[0]?.planId);
		expect(apply.mock.calls[0]?.[1]).toEqual({
			confirmedByUser: true,
			planId: confirm.mock.calls[0]?.[0]?.planId,
		});
		await view.onClose();
	});

	it('names the planner refusal instead of a generic nothing-to-repair Notice', async () => {
		const { app, plugin } = setup();
		const registerSpy = vi.spyOn(plugin, 'registerView');
		const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
		await plugin.onload();
		app.workspace.setLayoutReady__();
		await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

		const view = dashboardFactory(registerSpy)(new MockLeaf(app));
		await view.onOpen();
		const confirm = vi.spyOn(RepairConfirmationModal.prototype, 'confirm').mockResolvedValue(null);
		const refused: MocSuggestion = {
			...mocSuggestion,
			suggestedTitle: '',
			suggestion: {
				kind: 'create-moc',
				payload: { community: 7, title: '', members: ['moc-members/Alpha.md'] },
			},
		};
		const bus = (plugin as unknown as { reportBus: EventTarget }).reportBus;
		bus.dispatchEvent(
			new CustomEvent(ANALYSIS_REPORT_EVENT, {
				detail: { mocSuggestions: [refused] } as unknown as AnalysisReport,
			}),
		);
		flushSync();

		view.contentEl.querySelector<HTMLButtonElement>('.sgh-dashboard-moc-create')?.click();

		const messages = () =>
			notice.mock.calls.map(([message]) =>
				typeof message === 'string' ? message : (message.textContent ?? ''),
			);
		// The planner refused with its typed kind: that kind is the actionable part.
		await vi.waitFor(() => expect(messages().some((m) => m.includes('unknown_suggestion'))).toBe(true));
		expect(messages().some((m) => m === 'Nothing to repair for this suggestion')).toBe(false);
		expect(confirm).not.toHaveBeenCalled();
		await view.onClose();
	});

	it('titles the confirmation from the payload the planner will actually create', async () => {
		const { app, plugin } = setup();
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();
		app.workspace.setLayoutReady__();
		await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

		const view = dashboardFactory(registerSpy)(new MockLeaf(app));
		await view.onOpen();
		// Cancel at the modal: the title is the property under test, not the apply.
		const confirm = vi.spyOn(RepairConfirmationModal.prototype, 'confirm').mockResolvedValue(null);

		const divergent: MocSuggestion = {
			...mocSuggestion,
			suggestedTitle: 'MOC - Ranking label',
			suggestion: {
				kind: 'create-moc',
				payload: { community: 7, title: 'MOC - Planned file', members: ['moc-members/Alpha.md'] },
			},
		};
		const bus = (plugin as unknown as { reportBus: EventTarget }).reportBus;
		bus.dispatchEvent(
			new CustomEvent(ANALYSIS_REPORT_EVENT, {
				detail: { mocSuggestions: [divergent] } as unknown as AnalysisReport,
			}),
		);
		flushSync();

		view.contentEl.querySelector<HTMLButtonElement>('.sgh-dashboard-moc-create')?.click();

		await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
		// The user confirms the file the planner writes, never the ranking label.
		expect(confirm.mock.calls[0]?.[0]?.title).toBe('Create map of content: MOC - Planned file');
		await view.onClose();
	});

	it('forwards onCreateMoc to the mounted dashboard and exposes no executor or vault handle to the view', async () => {
		const { app, plugin } = setup();
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();

		const view = dashboardFactory(registerSpy)(new MockLeaf(app));
		const deps = (view as unknown as { deps: Record<string, unknown> }).deps;
		expect(typeof deps['onCreateMoc']).toBe('function');
		for (const forbidden of ['vault', 'executor', 'repairService']) {
			expect(Object.prototype.hasOwnProperty.call(deps, forbidden)).toBe(false);
			// The view is a strict-proxy mock: an unmocked property access throws,
			// so ownership is checked without ever reading the property.
			expect(Object.prototype.hasOwnProperty.call(view, forbidden)).toBe(false);
		}

		await view.onOpen();
		const bus = (plugin as unknown as { reportBus: EventTarget }).reportBus;
		bus.dispatchEvent(
			new CustomEvent(ANALYSIS_REPORT_EVENT, {
				detail: { mocSuggestions: [mocSuggestion] } as unknown as AnalysisReport,
			}),
		);
		flushSync();

		// The mounted component received the prop: the row renders its Create control.
		expect(view.contentEl.querySelectorAll('.sgh-dashboard-moc-row')).toHaveLength(1);
		expect(view.contentEl.querySelector('.sgh-dashboard-moc-create')).not.toBeNull();
		await view.onClose();
	});
});

/** The ignore-list consultation flow: persistence, learning and projection through production wiring. */
describe('ignore-list consultation from the dashboard', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const setup = () => {
		const app = App.createConfigured__({ files: {} });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		(plugin as unknown as { data__: unknown }).data__ = {
			thresholds: { persistIndex: false },
		};
		return { app, plugin };
	};

	const makeDetectionReport = (findings: readonly Finding[]): DetectionReport => ({
		findings,
		health: {
			connectivity: 1,
			linkIntegrity: 1,
			structure: 1,
			freshness: 1,
			densityBand: 'sparse',
		},
		metrics: [],
		summary: {
			notes: 4,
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
		graph: { nodes: 4, edges: 2, unresolved: 0 },
		factCoverage: { notesWithFacts: 4, totalNotes: 4 },
		detectorErrors: [],
	});

	const makeFinding = (id: string, a: string, b: string): Finding => ({
		id,
		kind: 'orphan',
		confidence: 0.9,
		notes: [a, b],
		explanation: `${a} is isolated`,
		suggestion: { kind: 'reconnect-orphan', payload: { note: a } },
	});

	/** The factory main registered for the dashboard view type. */
	const dashboardFactory = (registerSpy: {
		mock: { calls: [string, unknown][] };
	}): ((leaf: WorkspaceLeaf) => DashboardView) => {
		const factory = registerSpy.mock.calls.find(([type]) => type === DASHBOARD_VIEW_TYPE)?.[1];
		expect(factory).toBeDefined();
		return factory as (leaf: WorkspaceLeaf) => DashboardView;
	};

	type Persisted = {
		repair?: { ignoredPairs?: { pair: string }[]; learnedWeights?: Record<string, number> };
	};

	const persistedOf = (plugin: SemanticGraphHealerPlugin): Persisted =>
		(plugin as unknown as { data__: Persisted }).data__;

	const dispatchReport = (plugin: SemanticGraphHealerPlugin, findings: readonly Finding[]): void => {
		const bus = (plugin as unknown as { reportBus: EventTarget }).reportBus;
		bus.dispatchEvent(
			new CustomEvent(DETECTION_REPORT_EVENT, { detail: makeDetectionReport(findings) }),
		);
		flushSync();
	};

	it('persists the canonical pair, records one ignored outcome and consults the service matcher when a dashboard row is ignored', async () => {
		const { app, plugin } = setup();
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();
		app.workspace.setLayoutReady__();
		await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

		const view = dashboardFactory(registerSpy)(new MockLeaf(app));
		await view.onOpen();
		const isIgnoredPair = vi.spyOn(plugin.repairService, 'isIgnoredPair');

		dispatchReport(plugin, [makeFinding('hidden', 'A.md', 'B.md'), makeFinding('kept', 'C.md', 'D.md')]);
		view.contentEl
			.querySelector<HTMLButtonElement>('[data-finding-id="hidden"] .sgh-finding-ignore')
			?.click();

		await vi.waitFor(() =>
			expect(persistedOf(plugin).repair?.ignoredPairs?.map((entry) => entry.pair)).toContain(
				'A.md|B.md',
			),
		);
		await vi.waitFor(() =>
			expect(persistedOf(plugin).repair?.learnedWeights?.['reconnect-orphan'] ?? 1).toBeLessThan(1),
		);
		// Exactly one ignored-feedback record from neutral: 0.9, not 0.81.
		expect(persistedOf(plugin).repair?.learnedWeights?.['reconnect-orphan']).toBeCloseTo(0.9);
		// The projection consults the audit-named matcher, not a parallel rule.
		expect(isIgnoredPair).toHaveBeenCalledWith('A.md', 'B.md');

		await view.onClose();
	});

	it('removes the ignored row from the mounted list after the ignore write while the other finding stays', async () => {
		const { app, plugin } = setup();
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();
		app.workspace.setLayoutReady__();
		await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

		const view = dashboardFactory(registerSpy)(new MockLeaf(app));
		await view.onOpen();
		dispatchReport(plugin, [makeFinding('hidden', 'A.md', 'B.md'), makeFinding('kept', 'C.md', 'D.md')]);
		expect(view.contentEl.querySelectorAll('.sgh-finding-row')).toHaveLength(2);

		view.contentEl
			.querySelector<HTMLButtonElement>('[data-finding-id="hidden"] .sgh-finding-ignore')
			?.click();

		await vi.waitFor(() =>
			expect(persistedOf(plugin).repair?.ignoredPairs?.map((entry) => entry.pair)).toContain(
				'A.md|B.md',
			),
		);
		flushSync();
		expect(view.contentEl.querySelector('[data-finding-id="hidden"]')).toBeNull();
		expect(view.contentEl.querySelector('[data-finding-id="kept"]')).not.toBeNull();

		await view.onClose();
	});

	it('persists the pair through the direct merge write, fires the ignore event and records no learned weight when the dashboard opens before the pipeline', async () => {
		const { app, plugin } = setup();
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();
		// Layout ready has not built the repair pipeline, so the service is
		// genuinely absent. The strict mock throws on absent properties, so
		// materialize the real pre-pipeline undefined before reading it.
		(plugin as unknown as { repairService: unknown }).repairService = undefined;
		expect(plugin.repairService).toBeUndefined();

		const view = dashboardFactory(registerSpy)(new MockLeaf(app));
		await view.onOpen();
		const repairBus = (plugin as unknown as { repairBus: EventTarget }).repairBus;
		let ignoredEvents = 0;
		repairBus.addEventListener('sgh:ignore-list-changed', () => {
			ignoredEvents += 1;
		});

		dispatchReport(plugin, [makeFinding('hidden', 'A.md', 'B.md')]);
		view.contentEl
			.querySelector<HTMLButtonElement>('[data-finding-id="hidden"] .sgh-finding-ignore')
			?.click();

		await vi.waitFor(() =>
			expect(persistedOf(plugin).repair?.ignoredPairs?.map((entry) => entry.pair)).toContain(
				'A.md|B.md',
			),
		);
		expect(persistedOf(plugin).repair?.learnedWeights).toBeUndefined();
		expect(ignoredEvents).toBe(1);

		await view.onClose();
	});
});

/** Apply All input projection: an ignored pair never reaches the batch. */
describe('Apply All excludes ignored pairs', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const setup = (repair?: unknown) => {
		const app = App.createConfigured__({ files: {} });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		(plugin as unknown as { data__: unknown }).data__ = {
			thresholds: { persistIndex: false },
			...(repair === undefined ? {} : { repair }),
		};
		return { app, plugin };
	};

	const makeDetectionReport = (findings: readonly Finding[]): DetectionReport => ({
		findings,
		health: {
			connectivity: 1,
			linkIntegrity: 1,
			structure: 1,
			freshness: 1,
			densityBand: 'sparse',
		},
		metrics: [],
		summary: {
			notes: 4,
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
		graph: { nodes: 4, edges: 2, unresolved: 0 },
		factCoverage: { notesWithFacts: 4, totalNotes: 4 },
		detectorErrors: [],
	});

	const makeFinding = (id: string, a: string, b: string): Finding => ({
		id,
		kind: 'orphan',
		confidence: 0.9,
		notes: [a, b],
		explanation: `${a} is isolated`,
		suggestion: { kind: 'reconnect-orphan', payload: { note: a } },
	});

	/** A zero-pending prepared batch: the command notifies and never opens the modal. */
	const zeroPendingBatch = {
		plan: {
			id: 'plan-apply-all',
			batchId: 'batch-apply-all',
			reason: { suggestionKind: 'reconnect-orphan' as const },
			steps: [],
		},
		items: [],
		requiresConfirmation: false,
	};

	const prepareFor = (plugin: SemanticGraphHealerPlugin, report: DetectionReport) => {
		const detection = (plugin as unknown as { detectionService: DetectionService }).detectionService;
		vi.spyOn(detection, 'getLastReport').mockReturnValue(report);
		return vi.spyOn(plugin.repairService, 'prepareBatch').mockResolvedValue(zeroPendingBatch);
	};

	const runApplyAll = (addCommand: { mock: { calls: unknown[][] } }): void => {
		const command = addCommand.mock.calls
			.map(([candidate]) => candidate as { id?: string; callback?: () => void })
			.find((candidate) => candidate.id === 'sgh-apply-all');
		expect(command).toBeDefined();
		command?.callback?.();
	};

	const idsOf = (inputs: readonly unknown[]): (string | undefined)[] =>
		(inputs as readonly BatchItemInput[]).map((input) => input.finding?.id);

	it('drops an ignored pair from the all-eligible batch while a non-ignored finding still reaches prepareBatch', async () => {
		const { app, plugin } = setup({ ignoredPairs: [{ pair: 'A.md|B.md', addedAt: 1 }] });
		const addCommand = vi.spyOn(plugin, 'addCommand');
		await plugin.onload();
		app.workspace.setLayoutReady__();
		await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

		const prepare = prepareFor(
			plugin,
			makeDetectionReport([makeFinding('ignored', 'A.md', 'B.md'), makeFinding('kept', 'C.md', 'D.md')]),
		);
		runApplyAll(addCommand);

		await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
		expect(idsOf(prepare.mock.calls[0]?.[0] ?? [])).toEqual(['kept']);
	});

	it('lets every eligible finding through when the ignore list is empty', async () => {
		const { app, plugin } = setup();
		const addCommand = vi.spyOn(plugin, 'addCommand');
		await plugin.onload();
		app.workspace.setLayoutReady__();
		await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

		const prepare = prepareFor(
			plugin,
			makeDetectionReport([makeFinding('one', 'A.md', 'B.md'), makeFinding('two', 'C.md', 'D.md')]),
		);
		runApplyAll(addCommand);

		await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
		expect(idsOf(prepare.mock.calls[0]?.[0] ?? [])).toEqual(['one', 'two']);
	});

	it('drops a selected finding whose pair is ignored from the scoped batch too', async () => {
		const { app, plugin } = setup({ ignoredPairs: [{ pair: 'A.md|B.md', addedAt: 1 }] });
		await plugin.onload();
		app.workspace.setLayoutReady__();
		await vi.waitFor(() => expect(plugin.repairService).toBeDefined());

		const prepare = prepareFor(
			plugin,
			makeDetectionReport([makeFinding('ignored', 'A.md', 'B.md'), makeFinding('kept', 'C.md', 'D.md')]),
		);
		(plugin as unknown as { applyAllFromDashboard(ids: readonly string[]): void }).applyAllFromDashboard([
			'ignored',
			'kept',
		]);

		await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
		expect(idsOf(prepare.mock.calls[0]?.[0] ?? [])).toEqual(['kept']);
	});
});

describe('dashboard actions through the plugin factory', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const makeDetectionReport = (findings: readonly Finding[]): DetectionReport => ({
		findings,
		health: {
			connectivity: 1,
			linkIntegrity: 1,
			structure: 1,
			freshness: 1,
			densityBand: 'sparse',
		},
		metrics: [],
		summary: {
			notes: 4,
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
		graph: { nodes: 4, edges: 2, unresolved: 0 },
		factCoverage: { notesWithFacts: 4, totalNotes: 4 },
		detectorErrors: [],
	});

	const dashboardFactory = (registerSpy: {
		mock: { calls: [string, unknown][] };
	}): ((leaf: WorkspaceLeaf) => DashboardView) => {
		const factory = registerSpy.mock.calls.find(([type]) => type === DASHBOARD_VIEW_TYPE)?.[1];
		expect(factory).toBeDefined();
		return factory as (leaf: WorkspaceLeaf) => DashboardView;
	};

	it('repairs a row, exports the snapshot, re-reasons the selected finding and starts apply-all', async () => {
		const app = App.createConfigured__({ files: MOCK_VAULT_FILES });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		(plugin as unknown as { data__: unknown }).data__ = {
			thresholds: { persistIndex: false },
		};
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();
		app.workspace.setLayoutReady__();
		await vi.waitFor(() => expect(plugin.repairService).toBeDefined());
		expect((await plugin.automation.runAnalysis()).ok).toBe(true);

		const view = dashboardFactory(registerSpy)(new MockLeaf(app));
		await view.onOpen();

		// One finding that exists in the last detection report (so the reasoning
		// re-reason lookup resolves) with a suggestion every planner supports.
		const detection = (plugin as unknown as { detectionService?: DetectionService })
			.detectionService;
		expect(detection).toBeDefined();
		const real = detection?.getLastReport()?.findings.find((entry) => entry.notes.length > 0);
		expect(real).toBeDefined();
		const finding: Finding = {
			...real!,
			suggestion: {
				kind: 'add-reciprocal',
				payload: { from: 'notes/alpha.md', to: 'notes/beta.md' },
			},
		};
		const bus = (plugin as unknown as { reportBus: EventTarget }).reportBus;
		bus.dispatchEvent(
			new CustomEvent(DETECTION_REPORT_EVENT, { detail: makeDetectionReport([finding]) }),
		);
		flushSync();

		const service = plugin.repairService;
		const review = vi.spyOn(service, 'review');
		const prepare = vi.spyOn(service, 'prepareBatch');
		const confirm = vi
			.spyOn(RepairConfirmationModal.prototype, 'confirm')
			.mockResolvedValue(null);

		// Repair: review the row's suggestion and open the confirmation modal once.
		view.contentEl.querySelector<HTMLButtonElement>('.sgh-finding-repair')?.click();
		await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));

		// Export: the view host hands the live snapshot to the production handler,
		// which writes the dated CSV through the vault adapter.
		const create = vi.spyOn(app.vault, 'create');
		view.contentEl
			.querySelector<HTMLButtonElement>('.sgh-dashboard-export[data-export-format="csv"]')
			?.click();
		await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
		expect(create.mock.calls[0]?.[0]).toMatch(/sgh-export-findings-\d{4}-\d{2}-\d{2}\.csv$/);

		// Reasoning: switching to the tab mounts the shell against the plugin's
		// rationale supplier (no selected finding yet, so no re-reason fires).
		view.contentEl.querySelector<HTMLButtonElement>('[data-tab="reasoning"]')?.click();
		flushSync();
		expect(view.contentEl.querySelector('.sgh-reasoning-shell')).not.toBeNull();

		// Apply All: the shared command prepares the batch, then the modal cancels.
		view.contentEl.querySelector<HTMLButtonElement>('.sgh-dashboard-apply-all')?.click();
		await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));

		await view.onClose();
	});
});
