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
