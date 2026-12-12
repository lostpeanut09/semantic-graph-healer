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
	plugins: [workerSourceStub],
	resolve: {
		alias: {
			obsidian: '/tests/obsidian.ts',
		},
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
			// Measured on 2026-12-11 (full suite, win32, Node 26.5.1):
			// statements 85.15, branches 75.83, functions 92.03, lines 87.63.
			// Each threshold is the measured percentage rounded DOWN, so any
			// coverage regression turns the suite red instead of being reported.
			thresholds: {
				statements: 85,
				branches: 75,
				functions: 92,
				lines: 87,
			},
		},
	},
});
