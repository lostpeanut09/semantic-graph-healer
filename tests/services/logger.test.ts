import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealerLogger, SECRET_SHAPES, createPluginLogger, redactSecrets } from '../../src/services/logger';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('HealerLogger severity threshold', () => {
	it('filters debug and emits error at the default severity', () => {
		const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const logger = new HealerLogger();

		logger.debug('quiet');
		logger.error('loud');

		expect(debug).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledTimes(1);
	});

	it('emits nothing for debug at the default severity', () => {
		const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
		const logger = new HealerLogger();

		logger.debug('hidden');

		expect(debug).not.toHaveBeenCalled();
	});
});

describe('HealerLogger redaction', () => {
	it('redacts a registered secret id', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const logger = new HealerLogger('info', 5000, () => ['ai-provider-key']);

		logger.info('failed for ai-provider-key');

		const line = String(info.mock.calls[0]?.[0] ?? '');
		expect(line).toContain('<secret-id>');
		expect(line).not.toContain('ai-provider-key');
	});

	it('redacts bearer, sk- and api-key shapes', () => {
		const line = redactSecrets(
			'bearer abc123 and sk-abcdefgh1234 and api_key: s3cr3t-value',
			[],
			SECRET_SHAPES,
		);

		expect(line).toContain('<redacted>');
		expect(line).not.toContain('abc123');
		expect(line).not.toContain('sk-abcdefgh1234');
		expect(line).not.toContain('s3cr3t-value');
	});

	it('redacts a bearer token with base64 padding characters', () => {
		const line = redactSecrets('Bearer abc+def/ghi==', [], SECRET_SHAPES);

		expect(line).toContain('<redacted>');
		expect(line).not.toContain('abc');
		expect(line).not.toContain('+def');
		expect(line).not.toContain('/ghi');
		expect(line).not.toContain('==');
	});

	it('leaves a short sk- lookalike untouched', () => {
		const line = redactSecrets('sk-learn', [], SECRET_SHAPES);

		expect(line).toBe('sk-learn');
	});

	it('redacts sk-proj and sk_live token shapes', () => {
		const line = redactSecrets(
			'sk-proj-abc123456 and sk_live_xyz987654',
			[],
			SECRET_SHAPES,
		);

		expect(line).toContain('<redacted>');
		expect(line).not.toContain('abc123456');
		expect(line).not.toContain('xyz987654');
	});
});

describe('HealerLogger rate limit', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('applies the rate limit once per message key per window', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const logger = new HealerLogger();

		logger.info('same');
		logger.info('same');

		expect(info).toHaveBeenCalledTimes(1);
	});

	it('emits the first message again after the window boundary', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const logger = new HealerLogger();

		logger.info('same');
		vi.advanceTimersByTime(5000);
		logger.info('same');

		expect(info).toHaveBeenCalledTimes(2);
	});

	it('emits two different keys inside one window', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const logger = new HealerLogger();

		logger.info('alpha', 'key-a');
		logger.info('beta', 'key-b');

		expect(info).toHaveBeenCalledTimes(2);
	});

	it('keys the rate limit on the redacted message', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const logger = new HealerLogger();

		logger.info('failed sk-aaaaaaaa1');
		logger.info('failed sk-bbbbbbbb2');

		expect(info).toHaveBeenCalledTimes(1);
	});
});

describe('registry wiring and no-IO contract', () => {
	it('redacts ids and shapes', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const logger = createPluginLogger(() => ['ai-provider-key']);

		logger.warn('key ai-provider-key with bearer abc123 failed');

		expect(warn).toHaveBeenCalledTimes(1);
		const line = String(warn.mock.calls[0]?.[0] ?? '');
		expect(line).toContain('<secret-id>');
		expect(line).toContain('<redacted>');
	});

	it('masks a bearer token through the regex pass with an empty registry', () => {
		const line = redactSecrets('bearer abc123', [], SECRET_SHAPES);

		expect(line).toContain('<redacted>');
	});

	it('has no file or network surface', () => {
		const source = readFileSync(resolve(process.cwd(), 'src/services/logger.ts'), 'utf8');
		const forbidden = ['writeFile', 'appendFile', 'fetch(', 'requestUrl', 'XMLHttpRequest', 'telemetry'];

		expect(forbidden.filter((token) => source.includes(token))).toEqual([]);
	});
});
