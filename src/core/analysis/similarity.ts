/**
 * Neighbour-set similarity indices over the undirected projection: Jaccard,
 * Adamic-Adar and Resource Allocation, each pure, symmetric and finite on
 * every edge case (ANL-05).
 */
import { compareCodeUnits } from '../detection/id';

/**
 * |A ∩ B| / |A ∪ B| over two sorted neighbour lists (the projection guarantees
 * the order) with a sorted merge and no per-pair Set; 0 when the union is
 * empty, so two empty sets score 0 instead of NaN (T-06-15).
 */
export function jaccardIndex(a: readonly string[], b: readonly string[]): number {
	let i = 0;
	let j = 0;
	let intersection = 0;
	while (i < a.length && j < b.length) {
		const order = compareCodeUnits(a[i]!, b[j]!);
		if (order === 0) {
			intersection += 1;
			i += 1;
			j += 1;
		} else if (order < 0) {
			i += 1;
		} else {
			j += 1;
		}
	}
	const union = a.length + b.length - intersection;
	return union === 0 ? 0 : intersection / union;
}

/**
 * Σ 1/ln(deg z) over the common neighbours. A degree-1 neighbour is skipped:
 * 1/ln(1) is Infinity and would poison every later blend (Pitfall 8, T-06-14).
 */
export function adamicAdarIndex(
	common: readonly string[],
	degree: ReadonlyMap<string, number>,
): number {
	let score = 0;
	for (const path of common) {
		const neighbours = degree.get(path) ?? 0;
		if (neighbours >= 2) score += 1 / Math.log(neighbours);
	}
	return score;
}

/** Σ 1/deg z over the common neighbours; a missing or zero degree contributes nothing. */
export function resourceAllocationIndex(
	common: readonly string[],
	degree: ReadonlyMap<string, number>,
): number {
	let score = 0;
	for (const path of common) {
		const neighbours = degree.get(path) ?? 0;
		if (neighbours > 0) score += 1 / neighbours;
	}
	return score;
}
