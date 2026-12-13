/**
 * Deterministic ordering and finding ids. One code-unit comparator for the
 * whole detection core: locale-dependent ordering is a ban, not a style choice
 * (05-RESEARCH Pitfall 2).
 */
import { fnv1aHex } from '../../model/hash';

/** Total order by UTF-16 code unit; the only comparator the detection core may use. */
export function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Stable finding id: FNV-1a over detector id, discriminator and the sorted note
 * paths. The discriminator keeps two findings of one detector over the same
 * note set distinct (e.g. two broken linktexts from one source).
 */
export function findingId(detector: string, discriminator: string, notes: readonly string[]): string {
	const sorted = [...notes].sort(compareCodeUnits).join('\u0000');
	return fnv1aHex(`${detector}\u0000${discriminator}\u0000${sorted}`);
}
