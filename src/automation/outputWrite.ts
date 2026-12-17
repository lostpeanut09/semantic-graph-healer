/**
 * Obsidian-free JSON output writer for the URI automation surface.
 *
 * The path is untrusted URI input: every rejection invariant runs before any
 * adapter call (zero calls on rejection), then the injected normalizer runs
 * and the invariants are re-checked. Writes go only through the injected
 * DataAdapter-like exists/mkdir/write seam, never vault.create/modify, and
 * always stay under the hidden `.sgh/` root with a lowercase `.json` file.
 */
export const AUTOMATION_OUTPUT_ROOT = '.sgh';

/** The minimal adapter surface the writer needs; the normalizer is injectable. */
export interface OutputWriteDeps {
	exists(path: string): Promise<boolean>;
	mkdir(path: string): Promise<void>;
	write(path: string, data: string): Promise<void>;
	normalizePath?: (path: string) => string;
}

/** Why an output write failed: a rejected path or a serialization/write failure. */
export type OutputWriteError =
	| { readonly kind: 'invalid_output_path'; readonly path: string; readonly reason: string }
	| { readonly kind: 'write_failed'; readonly path: string; readonly message: string };

/** The typed outcome the URI handler turns into one Notice. */
export type OutputWriteResult =
	| { readonly ok: true; readonly path: string }
	| { readonly ok: false; readonly error: OutputWriteError };

/** Outcome of {@link sanitizeOutputPath}. */
export type SanitizeOutputPathResult =
	| { readonly ok: true; readonly path: string }
	| {
			readonly ok: false;
			readonly error: Extract<OutputWriteError, { kind: 'invalid_output_path' }>;
	  };

type PathCheck = { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string };

function invalidPath(path: string, reason: string): SanitizeOutputPathResult {
	return { ok: false, error: { kind: 'invalid_output_path', path, reason } };
}

/** Rejects traversal, absolute, drive-prefixed, dot/empty segment, non-json and outside-root paths. */
function checkOutputPath(input: string): PathCheck {
	if (input.trim() === '') return { ok: false, reason: 'Output path is empty' };
	if (input.includes('\0')) return { ok: false, reason: 'Output path must not contain null bytes' };
	const slashed = input.replace(/\\/g, '/');
	if (slashed.startsWith('/')) {
		return { ok: false, reason: 'Output path must be vault-relative, not absolute' };
	}
	const segments = slashed.replace(/\/+$/, '').split('/');
	if (segments.some((segment) => segment === '..')) {
		return { ok: false, reason: 'Output path must not contain .. segments' };
	}
	if (segments.some((segment) => /^[A-Za-z]:/.test(segment))) {
		return { ok: false, reason: 'Output path must not contain a drive-letter prefix' };
	}
	if (segments.some((segment) => segment === '' || segment === '.')) {
		return { ok: false, reason: 'Output path has an empty or dot segment' };
	}
	if (segments.length < 2 || segments[0] !== AUTOMATION_OUTPUT_ROOT) {
		return { ok: false, reason: `Output path must live strictly inside ${AUTOMATION_OUTPUT_ROOT}/` };
	}
	const filename = segments[segments.length - 1] ?? '';
	if (filename.length <= '.json'.length || !filename.endsWith('.json')) {
		return { ok: false, reason: 'Output path must end with a lowercase .json filename' };
	}
	return { ok: true, path: segments.join('/') };
}

/**
 * Sanitizes one raw output path: trim, normalize separators, apply the
 * injected normalizer when present and re-run every invariant on its output.
 * A throwing or escaping normalizer is a typed invalid_output_path.
 */
export function sanitizeOutputPath(
	rawPath: string,
	normalizePath?: (path: string) => string,
): SanitizeOutputPathResult {
	if (typeof rawPath !== 'string') return invalidPath(String(rawPath), 'Output path must be a string');
	const trimmed = rawPath.trim();
	const first = checkOutputPath(trimmed);
	if (!first.ok) return invalidPath(rawPath, first.reason);
	let candidate = first.path;
	if (normalizePath !== undefined) {
		let normalized: string;
		try {
			normalized = normalizePath(candidate);
		} catch {
			return invalidPath(rawPath, 'Output path could not be normalized');
		}
		if (typeof normalized !== 'string') {
			return invalidPath(rawPath, 'Output path could not be normalized');
		}
		const second = checkOutputPath(normalized);
		if (!second.ok) return invalidPath(rawPath, second.reason);
		candidate = second.path;
	}
	return { ok: true, path: candidate };
}

/** Message text for an unknown failure, matching the vault-error normalizer. */
function errorMessage(cause: unknown): string {
	if (cause instanceof Error) return cause.message;
	if (typeof cause === 'string') return cause;
	return 'Unknown output error';
}

/**
 * Sanitizes the path, serializes pretty-printed JSON before touching the
 * adapter, then ensures every parent folder exists (in order) and writes once.
 * Every failure is a typed OutputWriteResult; nothing throws out of this
 * function.
 */
export async function writeAutomationJson(
	deps: OutputWriteDeps,
	rawPath: string,
	payload: unknown,
): Promise<OutputWriteResult> {
	const sanitized = sanitizeOutputPath(rawPath, deps.normalizePath);
	if (!sanitized.ok) return sanitized;
	const path = sanitized.path;
	let content: string;
	try {
		const serialized = JSON.stringify(payload, null, 2);
		if (typeof serialized !== 'string') throw new Error('Payload is not JSON-serializable');
		content = serialized;
	} catch (cause) {
		return { ok: false, error: { kind: 'write_failed', path, message: errorMessage(cause) } };
	}
	try {
		// `DataAdapter.write` never creates intermediate folders, so every parent
		// segment of a nested path is ensured in order before the write.
		const parents = path.split('/').slice(0, -1);
		for (let depth = 1; depth <= parents.length; depth += 1) {
			const folder = parents.slice(0, depth).join('/');
			if (!(await deps.exists(folder))) await deps.mkdir(folder);
		}
		await deps.write(path, content);
		return { ok: true, path };
	} catch (cause) {
		return { ok: false, error: { kind: 'write_failed', path, message: errorMessage(cause) } };
	}
}
