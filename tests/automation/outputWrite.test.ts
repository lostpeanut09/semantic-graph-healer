import { describe, expect, it, vi } from 'vitest';
import type { OutputWriteDeps } from '../../src/automation/outputWrite';
import {
	AUTOMATION_OUTPUT_ROOT,
	sanitizeOutputPath,
	writeAutomationJson,
} from '../../src/automation/outputWrite';
import { createFakeOutputAdapter, type FakeOutputAdapter } from './fakes';

/** Explicit dependency wrappers around the recording fake output adapter. */
function depsFor(
	adapter: FakeOutputAdapter,
	normalizePath?: (path: string) => string,
): OutputWriteDeps {
	return {
		exists: (path) => adapter.exists(path),
		mkdir: (path) => adapter.mkdir(path),
		write: (path, data) => adapter.write(path, data),
		...(normalizePath === undefined ? {} : { normalizePath }),
	};
}

describe('automation output writer', () => {
	it('pins the hidden output root as .sgh', () => {
		expect(AUTOMATION_OUTPUT_ROOT).toBe('.sgh');
	});

	it('rejects every traversal, absolute, drive, non-json and outside-root path with zero adapter calls', async () => {
		const rejecting = [
			'',
			'   ',
			'/.sgh/report.json',
			'.sgh/../report.json',
			'../.sgh/report.json',
			'.sgh/sub/../../report.json',
			'C:/sgh/report.json',
			'C:\\sgh\\report.json',
			'.sgh/report.JSON',
			'.sgh/report.txt',
			'report.json',
			'.sgh',
			'.sgh/',
			'.sgh/report\u0000.json',
			'.sgh/./report.json',
			'.sgh//report.json',
		];
		for (const raw of rejecting) {
			const adapter = createFakeOutputAdapter();
			const result = await writeAutomationJson(depsFor(adapter), raw, { ok: true });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.kind).toBe('invalid_output_path');
			expect(adapter.calls).toEqual([]);
		}
	});

	it('rejects paths whose injected normalizePath throws or escapes the hidden root with zero calls', async () => {
		const throwing = createFakeOutputAdapter();
		const thrown = await writeAutomationJson(
			depsFor(throwing, () => {
				throw new Error('cannot normalize');
			}),
			'.sgh/report.json',
			{ ok: true },
		);
		expect(thrown.ok).toBe(false);
		if (!thrown.ok) expect(thrown.error.kind).toBe('invalid_output_path');
		expect(throwing.calls).toEqual([]);

		const escaping = createFakeOutputAdapter();
		const escaped = await writeAutomationJson(
			depsFor(escaping, () => '../.sgh/report.json'),
			'.sgh/report.json',
			{ ok: true },
		);
		expect(escaped.ok).toBe(false);
		if (!escaped.ok) expect(escaped.error.kind).toBe('invalid_output_path');
		expect(escaping.calls).toEqual([]);
	});

	it('writes pretty-printed JSON under .sgh and creates the hidden root only when missing', async () => {
		const payload = { status: 'ok', findings: [{ id: 'f-1' }] };
		const fresh = createFakeOutputAdapter();
		const result = await writeAutomationJson(depsFor(fresh), '.sgh/report.json', payload);

		expect(result.ok).toBe(true);
		if (result.ok) expect(result.path).toBe('.sgh/report.json');
		expect(fresh.calls.map((call) => call.method)).toEqual(['exists', 'mkdir', 'write']);
		expect(fresh.calls[0]?.path).toBe('.sgh');
		expect(fresh.calls[1]?.path).toBe('.sgh');
		expect(fresh.calls[2]?.path).toBe('.sgh/report.json');
		expect(fresh.calls[2]?.data).toBe(JSON.stringify(payload, null, 2));
	});

	it('does not mkdir when the hidden root already exists', async () => {
		const existing = createFakeOutputAdapter();
		existing.folders.add('.sgh');
		const result = await writeAutomationJson(depsFor(existing), '.sgh/report.json', { x: 1 });

		expect(result.ok).toBe(true);
		expect(existing.calls.map((call) => call.method)).toEqual(['exists', 'write']);
		expect(existing.calls.some((call) => call.method === 'mkdir')).toBe(false);
	});

	it('accepts nested paths and backslash paths normalized by the injected normalizer', async () => {
		const nested = createFakeOutputAdapter();
		const nestedResult = await writeAutomationJson(
			depsFor(nested),
			'.sgh/sub/report.json',
			{ nested: true },
		);
		expect(nestedResult.ok).toBe(true);
		if (nestedResult.ok) expect(nestedResult.path).toBe('.sgh/sub/report.json');
		expect(nested.calls.some((call) => call.method === 'write' && call.path === '.sgh/sub/report.json')).toBe(true);
		// Every parent segment is created in order before the write.
		expect(nested.calls.filter((call) => call.method === 'mkdir').map((call) => call.path)).toEqual([
			'.sgh',
			'.sgh/sub',
		]);

		const slashed = createFakeOutputAdapter();
		const normalizePath = vi.fn((path: string) => path.replace(/\\/g, '/'));
		const slashedResult = await writeAutomationJson(
			depsFor(slashed, normalizePath),
			'.sgh\\report.json',
			{ slashed: true },
		);
		expect(slashedResult.ok).toBe(true);
		if (slashedResult.ok) expect(slashedResult.path).toBe('.sgh/report.json');
		expect(normalizePath).toHaveBeenCalled();
	});

	it('returns typed write_failed with zero adapter calls when the payload cannot serialize', async () => {
		const adapter = createFakeOutputAdapter();
		const result = await writeAutomationJson(depsFor(adapter), '.sgh/report.json', 1n);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe('write_failed');
			expect(result.error.path).toBe('.sgh/report.json');
		}
		expect(adapter.calls).toEqual([]);
	});

	it('turns a write rejection into typed write_failed naming the sanitized path', async () => {
		const adapter = createFakeOutputAdapter();
		const rejecting: OutputWriteDeps = {
			exists: (path) => adapter.exists(path),
			mkdir: (path) => adapter.mkdir(path),
			write: () => Promise.reject(new Error('disk full')),
		};
		const result = await writeAutomationJson(rejecting, '.sgh/report.json', { ok: true });

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe('write_failed');
			if (result.error.kind === 'write_failed') {
				expect(result.error.path).toBe('.sgh/report.json');
				expect(result.error.message).toContain('disk full');
			}
		}
	});

	it('sanitizeOutputPath returns the canonical path or a typed invalid_output_path', () => {
		const valid = sanitizeOutputPath('  .sgh\\sub\\report.json  ');
		expect(valid).toEqual({ ok: true, path: '.sgh/sub/report.json' });
		const invalid = sanitizeOutputPath('..\\outside.json');
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) expect(invalid.error.kind).toBe('invalid_output_path');
	});
});
