export type Severity = 'debug' | 'info' | 'warn' | 'error';

export const ORDER: Record<Severity, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export const SECRET_SHAPES: readonly RegExp[] = [
	/bearer\s+[\w\-.]+/gi,
	/sk-[A-Za-z0-9]{8,}/g,
	/api[-_]?key["'\s:=]+\S+/gi,
];

/** RED stub — Task 1; the two-pass implementation replaces this in GREEN. */
export function redactSecrets(
	message: string,
	_ids: readonly string[],
	_shapes: readonly RegExp[],
): string {
	return message;
}

/** RED stub — Task 1; severity, dedup and rate limit arrive in GREEN. */
export class HealerLogger {
	constructor(
		_min: Severity = 'info',
		_windowMs = 5000,
		_secretIds: () => readonly string[] = () => [],
	) {}

	debug(_message: string, _key?: string): void {}
	info(_message: string, _key?: string): void {}
	warn(_message: string, _key?: string): void {}
	error(_message: string, _key?: string): void {}
}
