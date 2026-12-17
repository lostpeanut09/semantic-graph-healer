/**
 * RED stub - final signatures only; the implementation lands in GREEN.
 */
import type { Result } from '../model/errors';

export const AUTOMATION_OUTPUT_ROOT = '.sgh';

export interface OutputWriteDeps {
	exists(path: string): Promise<boolean>;
	mkdir(path: string): Promise<void>;
	write(path: string, data: string): Promise<void>;
	normalizePath?: (path: string) => string;
}

export type OutputWriteError =
	| { readonly kind: 'invalid_output_path'; readonly path: string; readonly reason: string }
	| { readonly kind: 'write_failed'; readonly path: string; readonly message: string };

export type OutputWriteResult =
	| { readonly ok: true; readonly path: string }
	| { readonly ok: false; readonly error: OutputWriteError };

export type SanitizeOutputPathResult =
	| { readonly ok: true; readonly path: string }
	| { readonly ok: false; readonly error: Extract<OutputWriteError, { kind: 'invalid_output_path' }> };

export function sanitizeOutputPath(
	rawPath: string,
	_normalizePath?: (path: string) => string,
): SanitizeOutputPathResult {
	return {
		ok: false,
		error: { kind: 'invalid_output_path', path: rawPath, reason: 'not implemented' },
	};
}

export async function writeAutomationJson(
	_deps: OutputWriteDeps,
	rawPath: string,
	_payload: unknown,
): Promise<OutputWriteResult> {
	return {
		ok: false,
		error: { kind: 'invalid_output_path', path: rawPath, reason: 'not implemented' },
	};
}

// Keep the Result import referenced in the RED stub so typecheck stays clean.
export type _Unused = Result<never, never>;
