import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

/**
 * Resolves the esbuild-only `?worker-source` specifier to an inert literal so
 * tests importing src/main.ts never hit the bundler plugin.
 */
const workerSourceStub = {
	name: 'worker-source-stub',
	enforce: 'pre' as const,
	resolveId(id: string) {
		return id.endsWith('?worker-source') ? '\0worker-source-stub' : null;
	},
	load(id: string) {
		return id === '\0worker-source-stub' ? 'export default "sgh-analysis-worker";' : null;
	},
};

export default defineConfig({
	plugins: [workerSourceStub, svelte()],
	resolve: {
		alias: {
			obsidian: '/tests/obsidian.ts',
		},
		// Svelte's package exports resolve to the server build by default under
		// Node conditions (mount() then throws lifecycle_function_unavailable);
		// jsdom tests need the browser condition so `mount` is the client entry.
		conditions: ['browser'],
	},
	test: {
		globals: true,
		environment: 'jsdom',
		setupFiles: ['obsidian-test-mocks/vitest-setup', 'tests/setup/indexeddb.ts'],
		include: ['tests/**/*.test.ts', 'tests/**/*.spec.ts'],
		coverage: {
			provider: 'v8',
			reporter: ['text', 'lcov'],
			exclude: ['**/*.test.ts', '**/*.spec.ts', '**/obsidian.ts'],
			// Measured on 2026-12-13 (full suite, win32, Node 26.5.1):
			// statements 92.68, branches 83.16, functions 95.95, lines 94.69.
			// Each threshold is the measured percentage rounded DOWN, so any
			// coverage regression turns the suite red instead of being reported.
			// Remaining 0-hit functions, each with its reason (dated 2026-12-13):
			// - main.ts openIndexDb log callback: only from a blocked upgrade or a 5 s open timeout.
			// - indexedDbIndex.ts late-open catch: runs only when the late close() throws.
			// - workerHost.ts default revokeObjectUrl: every test injects its own factory.
			// - nativeMetadataSource.ts issue map: only when the cached shape parses but its edges do not.
			// - schemas.ts onError issue map: optional-call short-circuit; no failing-schema caller passes onError.
			// - check-bundle-size.mjs CLI arg finder: the isCli block never runs when imported.
			// - errors.ts ok/err/withErrorBoundary and analysisCore.ts handleRequest: direct tests
			//   pass; the @vitest/web-worker merge reports 0 hits for the worker-side copy.
			// - tests/conftest.ts makePlugin: test helper.
			thresholds: {
				statements: 85,
				branches: 75,
				functions: 92,
				lines: 87,
			},
		},
	},
});
