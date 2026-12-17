import { App, Plugin } from 'obsidian';
import type { PluginManifest } from 'obsidian';

/**
 * conftest.ts — shared test fixtures built on obsidian-test-mocks.
 * The vitest alias `obsidian → /tests/obsidian.ts` re-exports the real mock package, so
 * `App.createConfigured__` seeds an in-memory vault with markdown files synchronously.
 */

export function createConfiguredApp(files: Record<string, string> = {}): App {
	return App.createConfigured__({ files });
}

export function createManifest(): PluginManifest {
	return {
		id: 'semantic-graph-healer',
		name: 'Semantic Graph Healer',
		version: '1.0.0',
		minAppVersion: '1.13.2',
		description: 'Diagnoses and repairs structural problems in large Obsidian knowledge graphs',
		author: 'lostpeanut09',
	};
}

export function makePlugin<T extends Plugin>(
	Ctor: new (app: App, manifest: PluginManifest) => T,
	app?: App,
): T {
	return new Ctor(app ?? createConfiguredApp(), createManifest());
}
