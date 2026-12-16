/**
 * Deterministic hashing shared across the plugin.
 *
 * Intentionally non-cryptographic: consumers are stable finding ids and per-vault
 * database names, where reproducibility matters and secrecy does not.
 */

/**
 * 32-bit FNV-1a over each UTF-16 code unit, as 8 lowercase hex characters.
 * The single implementation: `indexedDbIndex` re-exports it so vault database
 * names and finding ids can never drift onto two different hashes.
 */
export function fnv1aHex(input: string): string {
	let hash = 0x811c9dc5;
	for (let position = 0; position < input.length; position += 1) {
		hash ^= input.charCodeAt(position);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Total order by UTF-16 code unit; the one comparator every module may use. */
export function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The per-vault identity folded into every derived-store database name:
 * separators normalized and, on Windows, case folded, so two spellings of
 * one vault path cannot open two stores.
 */
export function vaultIdentity(basePath: string, isWindows: boolean): string {
	const normalized = basePath.replace(/\\/g, '/').replace(/\/+$/, '');
	return isWindows ? normalized.toLowerCase() : normalized;
}
