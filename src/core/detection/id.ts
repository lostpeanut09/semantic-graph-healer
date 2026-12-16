/**
 * Deterministic ordering and finding ids. One code-unit comparator for the
 * whole detection core: locale-dependent ordering is a ban, not a style choice
 * (05-RESEARCH Pitfall 2).
 */
import { compareCodeUnits, fnv1aHex } from '../../model/hash';

export { compareCodeUnits };

/**
 * Stable finding id: FNV-1a over detector id, discriminator and the sorted note
 * paths. The discriminator keeps two findings of one detector over the same
 * note set distinct (e.g. two broken linktexts from one source).
 */
export function findingId(detector: string, discriminator: string, notes: readonly string[]): string {
	const sorted = [...notes].sort(compareCodeUnits).join('\u0000');
	return fnv1aHex(`${detector}\u0000${discriminator}\u0000${sorted}`);
}
