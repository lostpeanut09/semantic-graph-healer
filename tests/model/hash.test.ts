import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fnv1aHex, vaultDbName } from '../../src/infra/indexedDbIndex';

describe('fnv1aHex', () => {
	it('matches the pinned FNV-1a 32-bit vectors', () => {
		expect(fnv1aHex('')).toBe('811c9dc5');
		expect(fnv1aHex('a')).toBe('e40c292c');
		expect(fnv1aHex('abc')).toBe('1a47e90b');
	});

	it('always returns 8 lowercase hex characters and separates inputs', () => {
		const inputs = ['', 'a', 'abc', 'hello', 'hello!', 'Semantic Graph Healer'];
		for (const input of inputs) {
			expect(fnv1aHex(input)).toMatch(/^[0-9a-f]{8}$/);
		}
		expect(new Set(inputs.map((input) => fnv1aHex(input))).size).toBe(inputs.length);
	});

	it('lives in src/model/hash.ts as the single implementation', () => {
		expect(existsSync('src/model/hash.ts'), 'src/model/hash.ts must exist').toBe(true);
		const hashSource = readFileSync('src/model/hash.ts', 'utf8');
		expect(hashSource).toMatch(/export function fnv1aHex/);
		expect(hashSource.match(/0x811c9dc5/g)).toHaveLength(1);

		const indexSource = readFileSync('src/infra/indexedDbIndex.ts', 'utf8');
		expect(indexSource).not.toMatch(/0x811c9dc5/);
		expect(indexSource).toMatch(/export \{ fnv1aHex \}/);
	});
});

describe('vaultDbName through the re-export', () => {
	it('keeps the database name byte-identical', () => {
		expect(vaultDbName('C:/vault', true)).toBe('sgh-index::7ac76cdf');
	});
});
