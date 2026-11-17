import { webcrypto } from 'node:crypto';
import { Notice } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	AI_PROVIDER_KEY_ID,
	KeychainService,
	PBKDF2_ITERATIONS,
	SGHK1_PREFIX,
} from '../../src/services/keychainService';
import { settingsSchema } from '../../src/model/schemas';
import type { PluginSettings } from '../../src/types';
import { createConfiguredApp } from '../conftest';

// jsdom's crypto has getRandomValues but no subtle; the plugin runs in Electron, which has both.
if (!globalThis.crypto?.subtle) vi.stubGlobal('crypto', webcrypto);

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
});

/** Task 2 — the locked sghk1 obfuscation-grade fallback record. */
describe('KeychainService sghk1 fallback', () => {
	it('writes an sghk1 record on the fallback path', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		expect(await service.set('first-id', 'secret-value')).toBe('fallback');
		expect(settings.snapshot().ai.fallbackKey?.startsWith(SGHK1_PREFIX) ?? false).toBe(true);
	});

	it('round-trips a secret through the sghk1 record', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-value');
		expect(await service.get('first-id')).toBe('secret-value');
	});

	it('ignores a record with a different prefix', async () => {
		const settings = makeSettings();
		const base = settings.snapshot();
		settings.accessor.write({ ...base, ai: { ...base.ai, fallbackKey: 'other:YWJj' } });
		const service = new KeychainService(createConfiguredApp(), settings.accessor);
		expect(await service.get('first-id')).toBeNull();
	});

	it('produces distinct records for two ids', async () => {
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-one');
		const first = settings.snapshot().ai.fallbackKey ?? '';
		await service.set('second-id', 'secret-two');
		const second = settings.snapshot().ai.fallbackKey ?? '';
		expect(first === second).toBe(false);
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

	it('shows one obfuscation-grade disclosure on first fallback use only', async () => {
		const spy = noticeSpy();
		const settings = makeSettings();
		const service = new KeychainService(unavailableStorage(), settings.accessor);
		await service.set('first-id', 'secret-one');
		expect(spy).toHaveBeenCalledTimes(1);
		const message = String(spy.mock.calls[0][0]);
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
