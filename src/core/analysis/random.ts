/**
 * The single seeded PRNG for pivots and fixtures: the centrality sampler and
 * the synthetic-vault generator draw from the same stream, so a seed means the
 * same sequence everywhere (06-RESEARCH "Don't Hand-Roll": no hand-written LCG).
 */

/**
 * A seeded 32-bit PRNG (mulberry32): the same seed yields the same sequence,
 * always. Callers that need reproducibility must not share one instance across
 * independent draws - create one per stream.
 */
export function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
