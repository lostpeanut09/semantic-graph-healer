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

/** 64-bit mask for the {@link contentDigestHex} passes. */
const FNV64_MASK = (1n << 64n) - 1n;

/** One 64-bit FNV-1a pass over UTF-16 code units (forward or reverse), as 16 hex chars. */
function fnv1a64Hex(input: string, offset: bigint, reverse: boolean): string {
	const prime = 0x100000001b3n;
	let hash = offset;
	const step = (code: number): void => {
		hash ^= BigInt(code);
		hash = (hash * prime) & FNV64_MASK;
	};
	if (reverse) {
		for (let position = input.length - 1; position >= 0; position -= 1) {
			step(input.charCodeAt(position));
		}
	} else {
		for (let position = 0; position < input.length; position += 1) {
			step(input.charCodeAt(position));
		}
	}
	return hash.toString(16).padStart(16, '0');
}

/**
 * Collision-resistant content digest for cache addressing: two independent
 * 64-bit FNV-1a passes (distinct offset bases; the second walks the input
 * in reverse) concatenated as 32 lowercase hex chars (128 bits) - birthday
 * collisions need on the order of 2^64 texts, unlike the 32-bit id hash
 * above, whose stable-id rationale does not transfer to content addressing
 * over tens of thousands of texts. Still non-cryptographic (no secrecy
 * claim); it is a correctness key, and stays synchronous so every existing
 * key-deriving caller keeps its shape.
 */
export function contentDigestHex(input: string): string {
	return (
		fnv1a64Hex(input, 0xcbf29ce484222325n, false) + fnv1a64Hex(input, 0x9e3779b97f4a7c15n, true)
	);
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
