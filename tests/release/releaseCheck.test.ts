// The release:check chain deliberately starts with `npm run typecheck` even
// though `npm run build` repeats it: the cheap static gate fails fast before
// the ~13-minute test leg, and the chain shape is locked by the phase context.
// This test is static by design - running the chain costs the full suite.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const LEGS = [
	'npm run typecheck',
	'npm test',
	'npm run build',
	'node scripts/check-bundle-size.mjs',
	'node scripts/check-version-sync.mjs',
	'node scripts/check-release-policy.mjs',
] as const;

function readReleaseCheckScript(): string | undefined {
	const packageJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
		scripts?: Record<string, string>;
	};
	return packageJson.scripts?.['release:check'];
}

/**
 * The one checker both the real assertion and the firing controls run through.
 * A leg must be present, unique, ordered, and joined to its neighbours by `&&`.
 */
function inspectReleaseCheck(script: string | undefined): { ok: boolean; problems: string[] } {
	if (typeof script !== 'string' || script.trim() === '') {
		return { ok: false, problems: ['release:check is missing from package.json scripts'] };
	}
	const problems: string[] = [];
	const positions: number[] = [];
	for (const leg of LEGS) {
		const first = script.indexOf(leg);
		positions.push(first);
		if (first === -1) {
			problems.push(`missing leg: ${leg}`);
			continue;
		}
		if (script.indexOf(leg, first + leg.length) !== -1) problems.push(`duplicated leg: ${leg}`);
	}
	for (let i = 1; i < positions.length; i++) {
		const previous = positions[i - 1];
		const current = positions[i];
		if (previous === undefined || current === undefined || previous === -1 || current === -1) {
			continue;
		}
		if (current < previous) {
			problems.push(`out of order: ${LEGS[i]} must come after ${LEGS[i - 1]}`);
		}
		const separator = script.slice(previous + (LEGS[i - 1] ?? '').length, current).trim();
		if (separator !== '&&') {
			problems.push(`${LEGS[i - 1]} and ${LEGS[i]} are not joined by &&`);
		}
	}
	return { ok: problems.length === 0, problems };
}

describe('release:check aggregator', () => {
	it('exists in package.json scripts', () => {
		expect(readReleaseCheckScript()).toBeTypeOf('string');
	});

	it('chains all six gates in the locked order, joined by &&', () => {
		const script = readReleaseCheckScript();
		expect(inspectReleaseCheck(script)).toEqual({ ok: true, problems: [] });
		expect(script).toBe(LEGS.join(' && '));
	});

	it('firing control: the checker rejects a chain with one leg dropped', () => {
		const script = readReleaseCheckScript();
		expect(script).toBeTypeOf('string');
		const doctored = (script ?? '').replace(` && ${LEGS[3]}`, '');
		expect(doctored).not.toBe(script);
		expect(inspectReleaseCheck(doctored).ok).toBe(false);
	});

	it('firing control: the checker rejects a duplicated leg', () => {
		const script = readReleaseCheckScript();
		const doctored = `${script ?? ''} && ${LEGS[1]}`;
		expect(inspectReleaseCheck(doctored).ok).toBe(false);
	});
});
