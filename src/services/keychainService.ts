import type { App } from 'obsidian';
import type { PluginSettings } from '../types';

/**
 * RED stub — Task 2 of plan 03-04. Exports exist so tests compile; values/behaviour are wrong
 * so the sghk1 tests fail on their assertions, not on a missing import. Replaced in GREEN.
 */
export const AI_PROVIDER_KEY_ID = 'ai-provider-key';
export const SGHK1_PREFIX = 'sghk1:';
export const PBKDF2_ITERATIONS = 220000;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
export const SEED_BYTES = 32;

export interface SettingsAccessor {
	read(): PluginSettings;
	write(next: PluginSettings): void | Promise<void>;
}

export class KeychainService {
	constructor(
		private readonly app: App,
		private readonly settings: SettingsAccessor,
	) {}

	async get(_id: string): Promise<string | null> {
		return null;
	}

	async set(_id: string, _value: string): Promise<'secret-storage' | 'fallback'> {
		return 'secret-storage';
	}

	registeredIds(): string[] {
		return [];
	}

	private static isValidId(id: string): boolean {
		return /^[a-z0-9-]+$/.test(id) && id.length <= 64;
	}

	private async writeFallback(_id: string, _value: string): Promise<void> {
		// Stub — the locked sghk1 record lands here in GREEN.
	}
}
