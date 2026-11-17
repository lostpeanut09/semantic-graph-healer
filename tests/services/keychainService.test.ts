import { describe, expect, it, vi } from 'vitest';
import { AI_PROVIDER_KEY_ID, KeychainService } from '../../src/services/keychainService';
import { createConfiguredApp } from '../conftest';

/**
 * Task 1 — the SecretStorage primary path, its read-back verification and id validation.
 * The obsidian mock's `secretStorage` stores synchronously, so the two failure modes that
 * matter on the real platform (a throw and a silent write) are simulated with spies.
 */
describe('KeychainService primary path', () => {
	it('prefers secret storage when the read back matches', () => {
		const app = createConfiguredApp();
		const service = new KeychainService(app);
		expect(service.set(AI_PROVIDER_KEY_ID, 'secret-value')).toBe('secret-storage');
		expect(service.get(AI_PROVIDER_KEY_ID)).toBe('secret-value');
	});

	it('routes to fallback when setSecret throws', () => {
		const app = createConfiguredApp();
		vi.spyOn(app.secretStorage, 'setSecret').mockImplementation(() => {
			throw new Error('Secure storage is not available.');
		});
		const service = new KeychainService(app);
		expect(service.set(AI_PROVIDER_KEY_ID, 'secret-value')).toBe('fallback');
	});

	it('routes to fallback on a silent keychain write', () => {
		const app = createConfiguredApp();
		// Real setSecret persists fire-and-forget: a failed OS write still returns normally.
		vi.spyOn(app.secretStorage, 'setSecret').mockImplementation(() => undefined);
		const service = new KeychainService(app);
		expect(service.set(AI_PROVIDER_KEY_ID, 'secret-value')).toBe('fallback');
	});

	it('rejects an invalid secret id before any write', () => {
		const app = createConfiguredApp();
		const setSpy = vi.spyOn(app.secretStorage, 'setSecret');
		const service = new KeychainService(app);
		const tooLong = 'a'.repeat(65);
		for (const id of ['ai_provider_key', 'AI-KEY', 'ai:key', tooLong]) {
			expect(() => service.set(id, 'value')).toThrow(/invalid secret id/);
		}
		expect(setSpy).not.toHaveBeenCalled();
	});

	it('lists registered ids without values', () => {
		const app = createConfiguredApp();
		const service = new KeychainService(app);
		service.set('first-id', 'value-one');
		service.set('second-id', 'value-two');
		const ids = service.registeredIds();
		expect(ids).toContain('first-id');
		expect(ids).toContain('second-id');
		expect(JSON.stringify(ids)).not.toContain('value-one');
		expect(JSON.stringify(ids)).not.toContain('value-two');
	});
});
