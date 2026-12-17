import { afterEach, describe, it, expect, vi } from 'vitest';
import { App, Notice, Platform, Plugin } from 'obsidian';
import SemanticGraphHealerPlugin from '../src/main';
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
import { DetectionService } from '../src/services/detectionService';
import { REPAIR_REPORT_EVENT } from '../src/services/repairService';
import { createManifest } from './conftest';
import { MOCK_VAULT_FILES } from './fixtures/mockVault';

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
			minAppVersion: '1.13.0',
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
				minAppVersion: '1.13.0',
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
});
