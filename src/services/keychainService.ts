import type { App } from 'obsidian';

/** D-09: the secret id the legacy plaintext `ai.apiKey` migrates into. */
export const AI_PROVIDER_KEY_ID = 'ai-provider-key';

/**
 * D-08/D-10: device-local credential store. `app.secretStorage` (Electron `safeStorage` on
 * desktop) is the sole primary path; the `sghk1` record is a documented obfuscation-grade
 * fallback, never a silent plaintext substitute.
 */
export class KeychainService {
	constructor(private readonly app: App) {}

	/** Never throws to its caller: an unavailable store simply reads as "no secret". */
	get(id: string): string | null {
		try {
			return this.app.secretStorage.getSecret(id);
		} catch {
			return null;
		}
	}

	/**
	 * The try/catch covers the two real throws ("Secure storage is not available." and an
	 * invalid id); the read-back covers a keychain write failure that `setSecret` reports only
	 * as a fire-and-forget rejected promise (03-RESEARCH Pitfall P4).
	 */
	set(id: string, value: string): 'secret-storage' | 'fallback' {
		if (!KeychainService.isValidId(id)) throw new Error(`invalid secret id: ${id}`);
		try {
			this.app.secretStorage.setSecret(id, value);
			if (this.app.secretStorage.getSecret(id) === value) return 'secret-storage';
		} catch {
			/* fall through to the fallback path */
		}
		this.writeFallback(id, value);
		return 'fallback';
	}

	/** D-13's redaction source: ids only, never values. */
	registeredIds(): string[] {
		return this.app.secretStorage.listSecrets();
	}

	/** Obsidian's own predicate, copied verbatim from the installed implementation. */
	private static isValidId(id: string): boolean {
		return /^[a-z0-9-]+$/.test(id) && id.length <= 64;
	}

	/** Stub — the locked sghk1 record is implemented in Task 2. */
	private writeFallback(_id: string, _value: string): void {
		// Intentionally empty for this task; the primary path is what is under test here.
	}
}
