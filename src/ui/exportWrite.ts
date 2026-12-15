/**
 * Collision-safe vault export writer: sanitizes the settings-chosen folder,
 * ensures it exists, suffixes filename collisions, and creates exactly once
 * through the injected adapter - never overwriting a user file (T-09-10,
 * T-09-11). Content arrives from the pure builders; settings and secrets
 * never reach this module.
 */
/** Plugin-owned export folder used when the folder setting is empty. */
export const DEFAULT_EXPORT_FOLDER = 'Semantic Graph Healer/exports';

/** The minimal adapter surface the writer needs, plus the injected clock. */
export interface ExportWriteDeps {
	/** Whether a vault path already exists. */
	exists(path: string): Promise<boolean>;
	/** Creates a file; the adapter throws when the path already exists. */
	create(path: string, data: string): Promise<unknown>;
	/** Creates a folder, including any missing parents. */
	createFolder(path: string): Promise<void>;
	/** Injected clock returning epoch milliseconds. */
	now(): number;
}

/** One export write request: folder setting, filename parts and content. */
export interface ExportWriteInput {
	/** The raw settings folder value; empty falls back to the plugin-owned default. */
	readonly folderSetting: string;
	/** Filename topic segment; sanitized to lowercase alphanumerics and hyphens. */
	readonly topic: string;
	/** File extension without or with a leading dot. */
	readonly extension: string;
	/** File content built by the export builders. */
	readonly content: string;
	/** Optional single-notice callback for the outcome. */
	readonly notify?: (message: string) => void;
}

/** Why an export write failed: bad folder, folder ensure failure, or create failure. */
export type ExportWriteError =
	| { kind: 'invalid_folder'; folder: string; reason: string }
	| { kind: 'folder_failed'; folder: string; message: string }
	| { kind: 'create_failed'; path: string; message: string };

/** The discriminated write outcome the caller turns into one typed Notice. */
export type ExportWriteResult =
	| { ok: true; path: string }
	| { ok: false; error: ExportWriteError };

type FolderSanitize =
	| { ok: true; folder: string }
	| { ok: false; error: Extract<ExportWriteError, { kind: 'invalid_folder' }> };

function invalidFolder(folder: string, reason: string): FolderSanitize {
	return { ok: false, error: { kind: 'invalid_folder', folder, reason } };
}

/**
 * Makes the settings folder safe to join under: an empty value falls back to
 * the plugin-owned default; backslashes become slashes and trailing slashes
 * are trimmed; absolute paths, drive-letter prefixes and dot-dot segments
 * are rejected before any adapter call can happen (T-09-10).
 */
function sanitizeFolder(raw: string): FolderSanitize {
	const trimmed = raw.trim();
	if (trimmed === '') return { ok: true, folder: DEFAULT_EXPORT_FOLDER };
	const slashed = trimmed.replace(/\\/g, '/');
	if (slashed.startsWith('/')) return invalidFolder(raw, 'Folder must be vault-relative, not absolute');
	const segments = slashed.replace(/\/+$/, '').split('/');
	if (segments.some((segment) => segment === '..')) {
		return invalidFolder(raw, 'Folder must not contain .. segments');
	}
	if (segments.some((segment) => /^[A-Za-z]:/.test(segment))) {
		return invalidFolder(raw, 'Folder must not contain a drive-letter prefix');
	}
	const kept = segments.filter((segment) => segment !== '' && segment !== '.');
	if (kept.length === 0) return invalidFolder(raw, 'Folder is empty after normalization');
	return { ok: true, folder: kept.join('/') };
}

/** Topic segment: lowercase alphanumerics and hyphens only, so it can never inject path separators. */
function sanitizeTopic(topic: string): string {
	const cleaned = topic
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-{2,}/g, '-')
		.replace(/^-+|-+$/g, '');
	return cleaned === '' ? 'export' : cleaned;
}

/** Extension segment: optional leading dot stripped, lowercase alphanumerics only. */
function sanitizeExtension(extension: string): string {
	const cleaned = extension.replace(/^\./, '').toLowerCase().replace(/[^a-z0-9]/g, '');
	return cleaned === '' ? 'txt' : cleaned;
}

/** Message text for an unknown thrown adapter failure, mirroring the vault-error normalization. */
function errorMessage(cause: unknown): string {
	if (cause instanceof Error) return cause.message;
	if (typeof cause === 'string') return cause;
	return 'Unknown export error';
}

/** UTC `YYYY-MM-DD` stamp for the injected clock value. */
function dateStamp(epochMs: number): string {
	const date = new Date(epochMs);
	const month = String(date.getUTCMonth() + 1).padStart(2, '0');
	const day = String(date.getUTCDate()).padStart(2, '0');
	return `${date.getUTCFullYear()}-${month}-${day}`;
}

/**
 * Writes one export through the adapter: sanitize the folder first (zero
 * adapter calls on rejection), ensure the folder, walk the `-2`, `-3`, …
 * collision suffixes until the dated filename is free, then create exactly
 * once. A create throw - the adapter's throw-on-existing backstop firing in
 * a race - becomes a typed failure naming the attempted path; there is no
 * silent retry and never an overwrite (T-09-11).
 */
export async function writeExport(
	deps: ExportWriteDeps,
	input: ExportWriteInput,
): Promise<ExportWriteResult> {
	const notify = input.notify ?? ((): void => undefined);
	const sanitized = sanitizeFolder(input.folderSetting);
	if (!sanitized.ok) {
		notify(`Export failed: invalid export folder "${input.folderSetting}"`);
		return { ok: false, error: sanitized.error };
	}
	const folder = sanitized.folder;
	try {
		if (!(await deps.exists(folder))) await deps.createFolder(folder);
	} catch (cause) {
		const message = errorMessage(cause);
		notify(`Export failed for folder ${folder}: ${message}`);
		return { ok: false, error: { kind: 'folder_failed', folder, message } };
	}
	const stem = `sgh-export-${sanitizeTopic(input.topic)}-${dateStamp(deps.now())}`;
	const extension = sanitizeExtension(input.extension);
	let candidate = `${folder}/${stem}.${extension}`;
	try {
		let suffix = 1;
		while (await deps.exists(candidate)) {
			suffix += 1;
			candidate = `${folder}/${stem}-${suffix}.${extension}`;
		}
	} catch (cause) {
		const message = errorMessage(cause);
		notify(`Export failed for ${candidate}: ${message}`);
		return { ok: false, error: { kind: 'create_failed', path: candidate, message } };
	}
	try {
		await deps.create(candidate, input.content);
	} catch (cause) {
		const message = errorMessage(cause);
		notify(`Export failed for ${candidate}: ${message}`);
		return { ok: false, error: { kind: 'create_failed', path: candidate, message } };
	}
	notify(`Export saved to ${candidate}`);
	return { ok: true, path: candidate };
}
