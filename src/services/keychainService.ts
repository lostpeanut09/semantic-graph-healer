import type { App } from 'obsidian';

/**
 * RED stub — Task 1 of plan 03-04. Methods return deliberately wrong values so the
 * primary-path tests fail on their assertions (not on a missing import). Replaced by the
 * real implementation in the GREEN commit.
 */
export const AI_PROVIDER_KEY_ID = 'ai-provider-key';

export class KeychainService {
	constructor(private readonly app: App) {}

	get(_id: string): string | null {
		return null;
	}

	set(_id: string, _value: string): 'secret-storage' | 'fallback' {
		return 'secret-storage';
	}

	registeredIds(): string[] {
		return [];
	}

	private writeFallback(_id: string, _value: string): void {
		// Stub — the sghk1 record lands here in Task 2.
	}
}
