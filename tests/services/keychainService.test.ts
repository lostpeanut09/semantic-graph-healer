import { webcrypto } from 'node:crypto';
import { Notice, Plugin } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	AI_PROVIDER_KEY_ID,
	KeychainService,
	PBKDF2_ITERATIONS,
	SGHK1_PREFIX,
	migrateApiKeyToKeychain,
	sanitizeApiKeySecretId,
	type SettingsAccessor,
} from '../../src/services/keychainService';
import { settingsSchema } from '../../src/model/schemas';
import { DEFAULT_SETTINGS, parseJsonSafe, type PluginSettings } from '../../src/types';
import { createConfiguredApp, createManifest } from '../conftest';

// jsdom's crypto has getRandomValues but no subtle; the plugin runs in Electron, which has both.
vi.stubGlobal('crypto', webcrypto);

afterEach(() => vi.restoreAllMocks());

function makeSettings() {
	let current: PluginSettings = settingsSchema.parse({ ai: {}, diagnostics: {}, thresholds: {} });
	return {
		accessor: {
			read: () => current,
			write: (next: PluginSettings) => {
				current = next;
			},
		},
		snapshot: () => current,
	};
}

/**
 * A double whose `update` serializes mutators on a tail and mutates the live
 * value at call time - the production accessor's two guarantees (enqueuePersist
 * serialization plus the fresh read) are exactly what the seal relies on.
 */
function makeUpdatingSettings() {
	let current: PluginSettings = settingsSchema.parse({ ai: {}, diagnostics: {}, thresholds: {} });
	let tail: Promise<unknown> = Promise.resolve();
	return {
		accessor: {
			read: () => current,
			write: (next: PluginSettings) => {
				current = next;
			},
			update: (mutate: (current: PluginSettings) => PluginSettings | Promise<PluginSettings>) => {
				const run = tail.then(async () => {
					current = await mutate(current);
				});
				tail = run.catch(() => undefined);
				return run;
			},
		},
		snapshot: () => current,
	};
}

function unavailableStorage() {
	const app = createConfiguredApp();
	vi.spyOn(app.secretStorage, 'setSecret').mockImplementation(() => {
		throw new Error('Secure storage is not available.');
	});
	return app;
}

type NoticeHook = { constructor__(message: DocumentFragment | string, duration?: number): void };
const noticeSpy = () => vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');

/** Task 1 — SecretStorage primary path, read-back and id validation. */
describe('KeychainService primary path', () => {
	it('prefers secret storage when the read back matches', async () => {
		const app = createConfiguredApp();
		const service = new KeychainService(app, makeSettings().accessor);
		expect(await service.set(AI_PROVIDER_KEY_ID, 'secret-value')).toBe('secret-storage');
		expect(await service.get(AI_PROVIDER_KEY_ID)).toBe('secret-value');
	});

	it('routes to fallback when setSecret throws', async () => {
		const app = unavailableStorage();
		const service = new KeychainService(app, makeSettings().accessor);
		expect(await service.set(AI_PROVIDER_KEY_ID, 'secret-value')).toBe('fallback');
	});

	it('routes to fallback on a silent keychain write', async () => {
		const app = createConfiguredApp();
		// Real setSecret persists fire-and-forget: a failed OS write still returns normally.
		vi.spyOn(app.secretStorage, 'setSecret').mockImplementation(() => undefined);
		const service = new KeychainService(app, makeSettings().accessor);
		expect(await service.set(AI_PROVIDER_KEY_ID, 'secret-value')).toBe('fallback');
	});

	it('returns the fresh fallback when the primary write was not confirmed', async () => {
		const app = createConfiguredApp();
		// WR-02: the host still holds an older value and the new write fails silently.
		vi.spyOn(app.secretStorage, 'getSecret').mockReturnValue('stale-secret');
		vi.spyOn(app.secretStorage, 'setSecret').mockImplementation(() => undefined);
		const service = new KeychainService(app, makeSettings().accessor);
		expect(await service.set('first-id', 'fresh-secret')).toBe('fallback');
		expect(await service.get('first-id')).toBe('fresh-secret');
	});

	it('clears the fallback record after a confirmed primary write', async () => {
		const settings = makeSettings();
		const fallbackOnly = new KeychainService(unavailableStorage(), settings.accessor);
		await fallbackOnly.set('first-id', 'old-secret');
		expect(settings.snapshot().ai.fallbackKeys['first-id']).toBeDefined();

		const service = new KeychainService(createConfiguredApp(), settings.accessor);
		expect(await service.set('first-id', 'new-secret')).toBe('secret-storage');
		expect(settings.snapshot().ai.fallbackKeys['first-id']).toBeUndefined();
		expect(await service.get('first-id')).toBe('new-secret');
	});

	it('keeps the primary path authoritative: no fallback write, and a superseded record is cleared', async () => {
		const settings = makeUpdatingSettings();
		const write = vi.spyOn(settings.accessor, 'write');
		const update = vi.spyOn(settings.accessor, 'update');
		const service = new KeychainService(createConfiguredApp(), settings.accessor);

		expect(await service.set('first-id', 'secret-value')).toBe('secret-storage');
		expect(write).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();

		const fallbackOnly = new KeychainService(unavailableStorage(), settings.accessor);
		await fallbackOnly.set('first-id', 'old-secret');
		expect(settings.snapshot().ai.fallbackKeys['first-id']).toBeDefined();

		const primaryAgain = new KeychainService(createConfiguredApp(), settings.accessor);
		expect(await primaryAgain.set('first-id', 'new-secret')).toBe('secret-storage');
		expect(settings.snapshot().ai.fallbackKeys['first-id']).toBeUndefined();
		expect(await primaryAgain.get('first-id')).toBe('new-secret');
	});

	it('never lets a corrupt fallback record hide a working primary', async () => {
		const app = createConfiguredApp();
		vi.spyOn(app.secretStorage, 'getSecret').mockReturnValue('primary-value');
		const settings = makeSettings();
		const base = settings.snapshot();
		const seed = btoa(String.fromCharCode(...new Uint8Array(32)));
		settings.accessor.write({
			...base,
			ai: { ...base.ai, fallbackKeys: { 'first-id': 'sghk1:%%%%' }, fallbackSeed: seed },
		});
		const service = new KeychainService(app, settings.accessor);
		await expect(service.get('first-id')).resolves.toBe('primary-value');
	});

	it('rejects an invalid secret id before any write', async () => {
		const app = createConfiguredApp();
		const setSpy = vi.spyOn(app.secretStorage, 'setSecret');
		const service = new KeychainService(app, makeSettings().accessor);
		const tooLong = 'a'.repeat(65);
		for (const id of ['ai_provider_key', 'AI-KEY', 'ai:key', tooLong]) {
			let threw = false;
			try {
				await service.set(id, 'value');
			} catch {
				threw = true;
			}
			expect(threw).toBe(true);
		}
		expect(setSpy).not.toHaveBeenCalled();
	});

	it('lists registered ids without values', async () => {
		const app = createConfiguredApp();
		const service = new KeychainService(app, makeSettings().accessor);
		await service.set('first-id', 'value-one');
		await service.set('second-id', 'value-two');
		const ids = service.registeredIds();
		expect(ids).toContain('first-id');
		expect(ids).toContain('second-id');
		expect(JSON.stringify(ids).includes('value-one')).toBe(false);
		expect(JSON.stringify(ids).includes('value-two')).toBe(false);
	});

	it('returns an empty id list when the secret registry throws', () => {
		const app = createConfiguredApp();
		vi.spyOn(app.secretStorage, 'listSecrets').mockImplementation(() => {
			throw new Error('registry unavailable');
		});
		const service = new KeychainService(app, makeSettings().accessor);
		expect(() => service.registeredIds()).not.toThrow();
		expect(service.registeredIds()).toEqual([]);
	});
});

/** Task 2 — the locked sghk1 obfuscation-grade fallback record. */
describe('KeychainService sghk1 fallback', () => {
	it('writes an sghk1 record on the fallback path', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		expect(await service.set('first-id', 'secret-value')).toBe('fallback');
		expect(settings.snapshot().ai.fallbackKeys['first-id']?.startsWith(SGHK1_PREFIX) ?? false).toBe(true);
	});

	it('round-trips a secret through the sghk1 record', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-value');
		expect(await service.get('first-id')).toBe('secret-value');
	});

	it('returns null for a malformed persisted record instead of throwing', async () => {
		const settings = makeSettings();
		const base = settings.snapshot();
		const seed = btoa(String.fromCharCode(...new Uint8Array(32)));
		settings.accessor.write({
			...base,
			ai: { ...base.ai, fallbackKeys: { 'first-id': 'sghk1:%%%%' }, fallbackSeed: seed },
		});
		const service = new KeychainService(createConfiguredApp(), settings.accessor);
		await expect(service.get('first-id')).resolves.toBeNull();
	});

	it('returns null for a malformed persisted seed instead of throwing', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-value');
		const written = settings.snapshot();
		settings.accessor.write({ ...written, ai: { ...written.ai, fallbackSeed: 'not-base64!' } });
		await expect(service.get('first-id')).resolves.toBeNull();
	});

	it('re-mints an empty persisted seed instead of writing an unreadable record', async () => {
		const settings = makeSettings();
		const base = settings.snapshot();
		settings.accessor.write({ ...base, ai: { ...base.ai, fallbackSeed: '' } });
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await expect(service.set('first-id', 'secret-value')).resolves.toBe('fallback');
		expect(atob(settings.snapshot().ai.fallbackSeed ?? '').length).toBe(32);
		await expect(service.get('first-id')).resolves.toBe('secret-value');
	});

	it('returns null for a wrong-length persisted seed', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-value');
		const written = settings.snapshot();
		settings.accessor.write({ ...written, ai: { ...written.ai, fallbackSeed: btoa('short') } });
		await expect(service.get('first-id')).resolves.toBeNull();
	});

	it('returns the primary value despite a malformed persisted record', async () => {
		const app = createConfiguredApp();
		vi.spyOn(app.secretStorage, 'getSecret').mockReturnValue('primary-value');
		const settings = makeSettings();
		const base = settings.snapshot();
		const seed = btoa(String.fromCharCode(...new Uint8Array(32)));
		settings.accessor.write({
			...base,
			ai: { ...base.ai, fallbackKeys: { 'first-id': 'sghk1:%%%%' }, fallbackSeed: seed },
		});
		const service = new KeychainService(app, settings.accessor);
		await expect(service.get('first-id')).resolves.toBe('primary-value');
	});

	it('ignores a record with a different prefix', async () => {
		const settings = makeSettings();
		const base = settings.snapshot();
		settings.accessor.write({ ...base, ai: { ...base.ai, fallbackKeys: { 'first-id': 'other:YWJj' } } });
		const service = new KeychainService(createConfiguredApp(), settings.accessor);
		expect(await service.get('first-id')).toBeNull();
	});

	it('round-trips two ids independently through the fallback store', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-one');
		await service.set('second-id', 'secret-two');
		expect(await service.get('first-id')).toBe('secret-one');
		expect(await service.get('second-id')).toBe('secret-two');
		expect(await service.get('third-id')).toBeNull();
	});

	it('keeps both records when two fallback writes race on a device with no seed and a clear drops only its own id', async () => {
		// No pre-seeded seed: both writes start from `fallbackSeed: null`, so the
		// race exercises the mint path. A seed captured before the serialized
		// commit would let the second write mint and persist its own seed,
		// orphaning the first record (the AES-GCM key derives from seed + salt).
		const settings = makeUpdatingSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);

		await Promise.all([
			service.set('first-id', 'secret-one'),
			service.set('second-id', 'secret-two'),
		]);

		expect(settings.snapshot().ai.fallbackKeys['first-id']).toBeDefined();
		expect(settings.snapshot().ai.fallbackKeys['second-id']).toBeDefined();
		await expect(service.get('first-id')).resolves.toBe('secret-one');
		await expect(service.get('second-id')).resolves.toBe('secret-two');

		await service.clear('first-id');
		expect(settings.snapshot().ai.fallbackKeys['first-id']).toBeUndefined();
		expect(settings.snapshot().ai.fallbackKeys['second-id']).toBeDefined();
	});

	it('seals against a seed that changed between read and commit instead of overwriting it', async () => {
		// A synced data.json can land after `writeFallback` reads its snapshot but
		// before the serialized commit applies the mutator. Overwriting the newer
		// seed would leave every record sealed under it permanently undecryptable.
		const external = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
		let current: PluginSettings = settingsSchema.parse({ ai: {}, diagnostics: {}, thresholds: {} });
		let changed = false;
		const accessor: SettingsAccessor = {
			read: () => current,
			write: (next) => {
				current = next;
			},
			update: async (mutate) => {
				if (!changed) {
					changed = true;
					current = { ...current, ai: { ...current.ai, fallbackSeed: external } };
				}
				current = await mutate(current);
			},
		};
		const service = new KeychainService(unavailableStorage(), accessor);

		await service.set('first-id', 'secret-value');

		expect(current.ai.fallbackSeed).toBe(external);
		await expect(service.get('first-id')).resolves.toBe('secret-value');
	});

	it('derives the fallback key at exactly 220000 iterations', () => {
		expect(PBKDF2_ITERATIONS).toBe(220000);
	});

	it('keeps the secret out of the persisted settings object', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-value');
		const stored = JSON.stringify(settings.snapshot());
		expect(stored.includes(SGHK1_PREFIX)).toBe(true);
		expect(stored.includes('secret-value')).toBe(false);
	});

	it('decrypts through the stored fallback seed after a reload', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-value');
		expect(settings.snapshot().ai.fallbackSeed !== null).toBe(true);
		const reloaded = new KeychainService(createConfiguredApp(), settings.accessor);
		expect(await reloaded.get('first-id')).toBe('secret-value');
	});

	it('re-mints the seed when the persisted one is malformed', async () => {
		const settings = makeSettings();
		const base = settings.snapshot();
		settings.accessor.write({ ...base, ai: { ...base.ai, fallbackSeed: 'not-base64!' } });
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await expect(service.set('first-id', 'secret-value')).resolves.toBe('fallback');
		const seed = settings.snapshot().ai.fallbackSeed;
		expect(seed).not.toBeNull();
		expect(() => atob(seed ?? '')).not.toThrow();
		expect(await service.get('first-id')).toBe('secret-value');
	});

	/**
	 * WR-01: `constructor` is the only Object.prototype name the all-lowercase id predicate
	 * accepts, and the fallback map is a plain object, so a bare lookup yields an inherited
	 * function instead of a record. Every id the predicate accepts must be safe on get, set
	 * and clear.
	 */
	it('never rejects for a prototype-named id', async () => {
		const settings = makeSettings();
		const base = settings.snapshot();
		const seed = btoa(String.fromCharCode(...new Uint8Array(32)));
		settings.accessor.write({ ...base, ai: { ...base.ai, fallbackSeed: seed } });
		const service = new KeychainService(createConfiguredApp(), settings.accessor);
		await expect(service.get('constructor')).resolves.toBeNull();
	});

	it('round-trips a prototype-named id through the fallback store', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await expect(service.set('constructor', 'proto-secret')).resolves.toBe('fallback');
		await expect(service.get('constructor')).resolves.toBe('proto-secret');
	});

	it('returns the primary value for a prototype-named id', async () => {
		const app = createConfiguredApp();
		vi.spyOn(app.secretStorage, 'getSecret').mockReturnValue('primary-value');
		const settings = makeSettings();
		const base = settings.snapshot();
		const seed = btoa(String.fromCharCode(...new Uint8Array(32)));
		settings.accessor.write({ ...base, ai: { ...base.ai, fallbackSeed: seed } });
		const service = new KeychainService(app, settings.accessor);
		await expect(service.get('constructor')).resolves.toBe('primary-value');
	});

	it('shows one obfuscation-grade disclosure on first fallback use only', async () => {
		const spy = noticeSpy();
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-one');
		expect(spy).toHaveBeenCalledTimes(1);
		const message = spy.mock.calls[0]?.[0] as string;
		expect(message.toLowerCase().includes('obfuscation-grade')).toBe(true);
		expect(message.toLowerCase().includes('data.json')).toBe(true);
		expect(message.toLowerCase().includes('sync')).toBe(true);
		await service.set('second-id', 'secret-two');
		expect(spy).toHaveBeenCalledTimes(1);
		const primary = new KeychainService(createConfiguredApp(), makeSettings().accessor);
		await primary.set('third-id', 'secret-three');
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

/** Task 2 - clear drops only the plugin-owned record; the shared store is never overwritten. */
describe('KeychainService clear', () => {
	it('drops the fallback record and reads as no secret afterwards', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-value');
		expect(settings.snapshot().ai.fallbackKeys['first-id']).toBeDefined();
		await service.clear('first-id');
		expect(settings.snapshot().ai.fallbackKeys['first-id']).toBeUndefined();
		expect(await service.get('first-id')).toBeNull();
	});

	it('never overwrites the shared primary entry', async () => {
		const app = createConfiguredApp();
		app.secretStorage.setSecret('openai-key', 'shared-value');
		const setSecret = vi.spyOn(app.secretStorage, 'setSecret');
		const service = new KeychainService(app, makeSettings().accessor);
		await service.clear('openai-key');
		expect(app.secretStorage.getSecret('openai-key')).toBe('shared-value');
		expect(setSecret).not.toHaveBeenCalled();
	});

	it('treats an empty primary value as absent', async () => {
		const app = createConfiguredApp();
		app.secretStorage.setSecret('first-id', '');
		const service = new KeychainService(app, makeSettings().accessor);
		expect(await service.get('first-id')).toBeNull();
	});

	it('writes only sghk1 ciphertext on the fallback path', async () => {
		const { plugin, keychain } = sharedStoreKeychain();
		await keychain.set('first-id', 'sk-fb-1');
		const ai = (plugin.data__ as { ai: { fallbackKeys: Record<string, string> } }).ai;
		expect(ai.fallbackKeys['first-id']?.startsWith(SGHK1_PREFIX) ?? false).toBe(true);
		expect(JSON.stringify(plugin.data__)).not.toContain('sk-fb-1');
	});
});

class TestPlugin extends Plugin {}
/** `data__` is mock-only, so it is absent from the real `obsidian` Plugin typings. */
type DataPlugin = Plugin & { data__: unknown };

/**
 * Production wiring in miniature: `SettingsAccessor.write` calls `plugin.saveData()` and `read`
 * parses the SAME `data.json` stand-in the migration re-reads. `read` is synchronous, so it
 * parses `data__` directly rather than awaiting `plugin.loadData()`; `SecretStorage` is
 * unavailable, forcing every write through the sghk1 fallback record.
 */
function sharedStoreKeychain() {
	const plugin = new TestPlugin(createConfiguredApp(), createManifest()) as DataPlugin;
	plugin.data__ = { ai: { apiKey: 'plaintext-secret' } };
	const app = unavailableStorage();
	vi.spyOn(app.secretStorage, 'getSecret').mockReturnValue(null);
	const accessor: SettingsAccessor = {
		read: () => parseJsonSafe(plugin.data__, settingsSchema, DEFAULT_SETTINGS),
		write: (next) => plugin.saveData(next),
	};
	return { plugin, app, accessor, keychain: new KeychainService(app, accessor) };
}

/** Task 3 — one-shot, idempotent migration of the legacy plaintext field. */
describe('KeychainService apiKey migration', () => {
	it('migration moves a plaintext ai.apiKey into the store exactly once', async () => {
		const { plugin, app, accessor, keychain } = sharedStoreKeychain();

		expect(await migrateApiKeyToKeychain(plugin, keychain)).toBe(true);
		expect(await keychain.get(AI_PROVIDER_KEY_ID)).toBe('plaintext-secret');
		const ai = (plugin.data__ as { ai: Record<string, unknown> }).ai;
		expect(Object.prototype.hasOwnProperty.call(ai, 'apiKey')).toBe(false);
		expect((ai.fallbackKeys as Record<string, string> | undefined)?.[AI_PROVIDER_KEY_ID]?.startsWith(SGHK1_PREFIX) ?? false).toBe(true);
		expect(ai.fallbackSeed).not.toBeNull();

		// A second load over the saved data must be a no-op, never overwrite a rotated key.
		expect(await migrateApiKeyToKeychain(plugin, keychain)).toBe(false);
		expect(await new KeychainService(app, accessor).get(AI_PROVIDER_KEY_ID)).toBe('plaintext-secret');
	});

	it('strips the plaintext key even when a secret is already stored', async () => {
		const { plugin, keychain } = sharedStoreKeychain();
		await keychain.set(AI_PROVIDER_KEY_ID, 'stored-secret');
		(plugin.data__ as { ai: Record<string, unknown> }).ai.apiKey = 'plaintext-secret';

		// WR-03: the stored-secret guard decides only whether to WRITE; the strip must still run.
		expect(await migrateApiKeyToKeychain(plugin, keychain)).toBe(false);
		const ai = (plugin.data__ as { ai: Record<string, unknown> }).ai;
		expect(Object.prototype.hasOwnProperty.call(ai, 'apiKey')).toBe(false);
		expect(await keychain.get(AI_PROVIDER_KEY_ID)).toBe('stored-secret');
	});

	it('leaves the stored secret byte-identical on a second migration', async () => {
		const { plugin, keychain } = sharedStoreKeychain();
		await keychain.set(AI_PROVIDER_KEY_ID, 'stored-secret');
		(plugin.data__ as { ai: Record<string, unknown> }).ai.apiKey = 'plaintext-secret';
		expect(await migrateApiKeyToKeychain(plugin, keychain)).toBe(false);
		const record = (plugin.data__ as { ai: { fallbackKeys: Record<string, string> } }).ai.fallbackKeys[
			AI_PROVIDER_KEY_ID
		];

		expect(await migrateApiKeyToKeychain(plugin, keychain)).toBe(false);
		expect(
			(plugin.data__ as { ai: { fallbackKeys: Record<string, string> } }).ai.fallbackKeys[
				AI_PROVIDER_KEY_ID
			],
		).toBe(record);
		expect(await keychain.get(AI_PROVIDER_KEY_ID)).toBe('stored-secret');
	});

	it('no plaintext survives migration in the persisted data', async () => {
		const { plugin, keychain } = sharedStoreKeychain();

		await migrateApiKeyToKeychain(plugin, keychain);
		const persisted = JSON.stringify(plugin.data__);
		expect(persisted.includes('plaintext-secret')).toBe(false);
		// `apiKeySecretId` is the allowed reference field; only the plaintext `apiKey` field is gone.
		expect(persisted.includes('"apiKey":')).toBe(false);
		const ai = (plugin.data__ as { ai: Record<string, unknown> }).ai;
		expect(Object.prototype.hasOwnProperty.call(ai, 'apiKey')).toBe(false);
		expect((ai.fallbackKeys as Record<string, string> | undefined)?.[AI_PROVIDER_KEY_ID]?.startsWith(SGHK1_PREFIX) ?? false).toBe(true);
		expect(ai.fallbackSeed).not.toBeNull();
		expect(await keychain.get(AI_PROVIDER_KEY_ID)).toBe('plaintext-secret');
	});

	it('keeps the fallback secret readable after migration on a keychain-less device', async () => {
		const { plugin, app, accessor, keychain } = sharedStoreKeychain();

		expect(await migrateApiKeyToKeychain(plugin, keychain)).toBe(true);
		expect(await keychain.get(AI_PROVIDER_KEY_ID)).toBe('plaintext-secret');

		// A fresh service over reloaded data must still find the record written by writeFallback.
		const reloaded = new KeychainService(app, accessor);
		expect(await reloaded.get(AI_PROVIDER_KEY_ID)).toBe('plaintext-secret');

		const ai = (plugin.data__ as { ai: Record<string, unknown> }).ai;
		expect((ai.fallbackKeys as Record<string, string> | undefined)?.[AI_PROVIDER_KEY_ID]?.startsWith(SGHK1_PREFIX) ?? false).toBe(true);
		expect(ai.fallbackSeed).not.toBeNull();
		expect(Object.prototype.hasOwnProperty.call(ai, 'apiKey')).toBe(false);

		// Idempotence: a second migration must not overwrite the stored secret.
		expect(await migrateApiKeyToKeychain(plugin, keychain)).toBe(false);
		expect(await reloaded.get(AI_PROVIDER_KEY_ID)).toBe('plaintext-secret');
	});

	it('links a migrated key to the settings reference', async () => {
		const { plugin, keychain } = sharedStoreKeychain();
		expect(await migrateApiKeyToKeychain(plugin, keychain)).toBe(true);
		const ai = (plugin.data__ as { ai: Record<string, unknown> }).ai;
		expect(ai.apiKeySecretId).toBe(AI_PROVIDER_KEY_ID);
	});

	it('never overwrites an existing reference during migration', async () => {
		const { plugin, keychain } = sharedStoreKeychain();
		(plugin.data__ as { ai: Record<string, unknown> }).ai.apiKeySecretId = 'user-key-1';
		expect(await migrateApiKeyToKeychain(plugin, keychain)).toBe(true);
		const ai = (plugin.data__ as { ai: Record<string, unknown> }).ai;
		expect(ai.apiKeySecretId).toBe('user-key-1');
	});
});

/** G-01: the reference field is healed without ever treating a real id as a value. */
describe('KeychainService legacy reference sanitize', () => {
	function referenceSetup(data: unknown) {
		const app = createConfiguredApp();
		const plugin = new TestPlugin(app, createManifest()) as DataPlugin;
		plugin.data__ = data;
		const accessor: SettingsAccessor = {
			read: () => parseJsonSafe(plugin.data__, settingsSchema, DEFAULT_SETTINGS),
			write: (next) => plugin.saveData(next),
		};
		return { plugin, app, keychain: new KeychainService(app, accessor) };
	}

	it('returns false and writes nothing for an empty reference', async () => {
		const { plugin, keychain } = referenceSetup({ ai: {} });
		const save = vi.spyOn(plugin, 'saveData');
		expect(await sanitizeApiKeySecretId(plugin, keychain)).toBe(false);
		expect(save).not.toHaveBeenCalled();
	});

	it('never treats the plugin id as a value on a new device', async () => {
		const { plugin, keychain } = referenceSetup({ ai: { apiKeySecretId: AI_PROVIDER_KEY_ID } });
		const save = vi.spyOn(plugin, 'saveData');
		expect(await sanitizeApiKeySecretId(plugin, keychain)).toBe(false);
		expect(save).not.toHaveBeenCalled();
	});

	it('leaves a reference that resolves in the keychain', async () => {
		const { plugin, app, keychain } = referenceSetup({ ai: { apiKeySecretId: 'user-key-1' } });
		app.secretStorage.setSecret('user-key-1', 'stored-value');
		const save = vi.spyOn(plugin, 'saveData');
		expect(await sanitizeApiKeySecretId(plugin, keychain)).toBe(false);
		expect(save).not.toHaveBeenCalled();
	});

	it('normalizes a malformed ai section without throwing or writing', async () => {
		for (const ai of [null, { apiKeySecretId: 42 }]) {
			const { plugin, keychain } = referenceSetup({ ai });
			const save = vi.spyOn(plugin, 'saveData');
			await expect(sanitizeApiKeySecretId(plugin, keychain)).resolves.toBe(false);
			expect(save).not.toHaveBeenCalled();
		}
	});

	it('moves a non-resolving legacy value under the plugin id', async () => {
		const { plugin, keychain } = referenceSetup({ ai: { apiKeySecretId: 'sk-legacy-1' } });
		expect(await sanitizeApiKeySecretId(plugin, keychain)).toBe(true);
		expect(await keychain.get(AI_PROVIDER_KEY_ID)).toBe('sk-legacy-1');
		const ai = (plugin.data__ as { ai: Record<string, unknown> }).ai;
		expect(ai.apiKeySecretId).toBe(AI_PROVIDER_KEY_ID);
		expect(JSON.stringify(plugin.data__)).not.toContain('sk-legacy-1');
	});

	it('rewrites the reference without overwriting a same-load primary', async () => {
		const { plugin, keychain } = referenceSetup({ ai: { apiKeySecretId: 'sk-legacy-ref' } });
		await keychain.set(AI_PROVIDER_KEY_ID, 'primary-value');
		expect(await sanitizeApiKeySecretId(plugin, keychain, true)).toBe(true);
		expect(await keychain.get(AI_PROVIDER_KEY_ID)).toBe('primary-value');
		const ai = (plugin.data__ as { ai: Record<string, unknown> }).ai;
		expect(ai.apiKeySecretId).toBe(AI_PROVIDER_KEY_ID);
	});
});
