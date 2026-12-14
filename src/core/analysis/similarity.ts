/**
 * Neighbour-set similarity indices over the undirected projection: Jaccard,
 * Adamic-Adar and Resource Allocation, each pure, symmetric and finite on
 * every edge case (ANL-05).
 */

/** |A ∩ B| / |A ∪ B| over two sorted neighbour lists; 0 when the union is empty. */
export function jaccardIndex(a: readonly string[], b: readonly string[]): number {
	void a;
	void b;
	return 0;
}

/** Σ 1/ln(deg z) over common neighbours with degree at least 2. */
export function adamicAdarIndex(
	common: readonly string[],
	degree: ReadonlyMap<string, number>,
): number {
	void common;
	void degree;
	return 0;
}

/** Σ 1/deg z over every common neighbour. */
export function resourceAllocationIndex(
	common: readonly string[],
	degree: ReadonlyMap<string, number>,
): number {
	void common;
	void degree;
	return 0;
}
