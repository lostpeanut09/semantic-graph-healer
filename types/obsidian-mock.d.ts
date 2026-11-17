/**
 * Type bridge for the obsidian-test-mocks alias used by vitest.
 *
 * At runtime the vitest alias resolves `obsidian` to `tests/obsidian.ts`, which re-exports
 * obsidian-test-mocks. That mock's `App` exposes mock-only statics (`createConfigured__`) and a
 * protected constructor, while `tsc` still sees the real `obsidian` typings. This augmentation
 * declares only the static factory the tests call; it does not weaken any real API surface.
 */
export {};

declare module 'obsidian' {
	namespace App {
		function createConfigured__(options?: { files?: Record<string, string> }): App;
	}

	interface Vault {
		createSync__(path: string, content: string): TFile;
	}

	interface Workspace {
		setLayoutReady__(): void;
	}
}
