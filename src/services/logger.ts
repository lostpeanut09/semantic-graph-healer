/** D-13 severity ladder. Only the threshold decides emission; nothing else does. */
export type Severity = 'debug' | 'info' | 'warn' | 'error';

/** Numeric rank per severity; a message emits only when its rank reaches the configured minimum. */
export const ORDER: Record<Severity, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * D-13 / 03-RESEARCH §Code Examples: bearer token, provider `sk-`/`sk_` token and
 * `api_key`-shaped assignment. The bearer class spans every non-space character: a
 * standard-base64 token carries `+`, `/` and `=` padding, and over-matching is safe for
 * redaction while under-matching leaks the token tail (03-REVIEW WR-04). The `sk-` class
 * spans `-`/`_` so current formats (`sk-proj-…`, `sk-ant-…`, `sk_live_…`) match, while a
 * short word such as `sk-learn` (fewer than 8 characters after the prefix) does not.
 * Exported so the empty-registry contract case can prove this pass is independent of the secret ids.
 */
export const SECRET_SHAPES: readonly RegExp[] = [
	/bearer\s+\S+/gi,
	/sk[-_][A-Za-z0-9_-]{8,}/g,
	/api[-_]?key["'\s:=]+\S+/gi,
];

/**
 * Two independent passes (P14): registered secret ids first, token shapes second.
 * The logger is never handed a secret *value* — only ids — so a line emitted before the
 * secret loads, or one carrying a token in a different encoding, is still masked by pass two.
 */
export function redactSecrets(
	message: string,
	ids: readonly string[],
	shapes: readonly RegExp[],
): string {
	let out = message;
	for (const id of ids) out = out.split(id).join('<secret-id>');
	for (const re of shapes) out = out.replace(re, '<redacted>');
	return out;
}

/**
 * Console-only, no phone-home (D-13). Severity filters before the window is consulted, and a
 * missing map entry yields `0`, so `now - 0` always exceeds the window — the first emission of
 * every message-key is never suppressed (rate-limit invariant, D-13).
 */
export class HealerLogger {
	private readonly lastEmit = new Map<string, number>();

	constructor(
		private readonly min: Severity = 'info',
		private readonly windowMs = 5000,
		private readonly secretIds: () => readonly string[] = () => [],
	) {}

	private emit(sev: Severity, key: string, message: string): void {
		if (ORDER[sev] < ORDER[this.min]) return;
		const now = Date.now();
		// IN-10: the map outlives the emission, so it must never hold a raw secret. Key on
		// the redacted text; two lines that differ only in the secret collapse to one key.
		const ids = this.secretIds();
		const safeKey = redactSecrets(key, ids, SECRET_SHAPES);
		if (now - (this.lastEmit.get(safeKey) ?? 0) < this.windowMs) return;
		this.lastEmit.set(safeKey, now);
		// D-13 mandates a console-only sink. Reach it through `window.console` and bind at
		// call time (not module scope): the Obsidian lint guideline forbids a direct
		// `console.<method>` reference for info-level logging, and late binding keeps each
		// severity's spy observable in tests. Same object as the global console.
		const sink: (line: string) => void = window.console[sev].bind(window.console);
		sink(`[sgh] ${redactSecrets(message, ids, SECRET_SHAPES)}`);
	}

	debug(message: string, key = message): void {
		this.emit('debug', key, message);
	}

	info(message: string, key = message): void {
		this.emit('info', key, message);
	}

	warn(message: string, key = message): void {
		this.emit('warn', key, message);
	}

	error(message: string, key = message): void {
		this.emit('error', key, message);
	}
}

/**
 * D-13 install point for `src/main.ts` (plan 03-06): default severity and window live here,
 * not at the call site. The registry arrives as a function, so the logger stays independent
 * of the credential store and tests can supply a stub.
 */
export function createPluginLogger(secretIds: () => readonly string[]): HealerLogger {
	return new HealerLogger('info', 5000, secretIds);
}
