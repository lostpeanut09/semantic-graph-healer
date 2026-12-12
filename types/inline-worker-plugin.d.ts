// The build helper is an untyped ESM tool script; this wildcard declaration is
// the grounded pattern for importing it from a TypeScript spec.
declare module '*inlineWorkerPlugin.mjs' {
	export function inlineWorkerPlugin(options?: { prod?: boolean }): import('esbuild').Plugin;
	export function forbidObsidianInWorker(): import('esbuild').Plugin;
}
