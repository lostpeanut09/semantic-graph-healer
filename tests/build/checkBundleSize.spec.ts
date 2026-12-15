import { describe, expect, it } from 'vitest';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawSizeGate from '../../scripts/check-bundle-size.mjs';

type SizeGate = {
	BUNDLE_BUDGET_BYTES: number;
	checkBundleSize: (bytes: number, budget?: number) => { ok: boolean; message: string };
	topContributors: (metafile: unknown, limit?: number) => Array<{ file: string; bytes: number }>;
};

const sizeGate = rawSizeGate as unknown as SizeGate;
const { BUNDLE_BUDGET_BYTES, checkBundleSize, topContributors } = sizeGate;

describe('check-bundle-size', () => {
	it('pins the 375 KB budget (INF-14 / D-10, revised 2026-12-15)', () => {
		expect(BUNDLE_BUDGET_BYTES).toBe(384000);
	});

	it('boundary: 384000 is ok, 384001 fails (the gate can fail)', () => {
		expect(checkBundleSize(383999).ok).toBe(true);
		expect(checkBundleSize(384000).ok).toBe(true);
		expect(checkBundleSize(384001).ok).toBe(false);
	});

	it('names actual and budget bytes in the failure message', () => {
		const { ok, message } = checkBundleSize(384001);
		expect(ok).toBe(false);
		expect(message).toContain('384001');
		expect(message).toContain('384000');
	});

	it('accepts an explicit budget override', () => {
		expect(checkBundleSize(10, 10).ok).toBe(true);
		expect(checkBundleSize(11, 10).ok).toBe(false);
	});

	it('topContributors sorts descending and honors the limit', () => {
		const metafile = {
			outputs: {
				'main.js': {
					inputs: {
						'small.js': { bytesInOutput: 10 },
						'big.js': { bytesInOutput: 300 },
						'mid.js': { bytesInOutput: 100 },
					},
				},
			},
		};
		expect(topContributors(metafile)).toEqual([
			{ file: 'big.js', bytes: 300 },
			{ file: 'mid.js', bytes: 100 },
			{ file: 'small.js', bytes: 10 },
		]);
		const topTwo = topContributors(metafile, 2);
		expect(topTwo).toHaveLength(2);
		expect(topTwo[0]).toEqual({ file: 'big.js', bytes: 300 });
	});
});
