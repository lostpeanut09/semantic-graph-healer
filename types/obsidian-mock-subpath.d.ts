/**
 * `obsidian-test-mocks@7.3.0` exposes `./obsidian` only through its package `exports` map.
 * This project's tsconfig uses the classic `node` module resolver, which cannot follow that map,
 * so declare the subpath as an ambient module. The runtime alias in vitest.config.ts resolves it
 * to the real package; the types come from `obsidian` (plus the mock-static augmentation in
 * obsidian-mock.d.ts).
 */
declare module 'obsidian-test-mocks/obsidian' {
	export * from 'obsidian';
}
