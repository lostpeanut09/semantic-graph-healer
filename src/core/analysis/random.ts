/**
 * The single seeded PRNG for pivots and fixtures: the centrality sampler and
 * the synthetic-vault generator draw from the same stream, so a seed means the
 * same sequence everywhere.
 */

/** RED stub: the mulberry32 stream is moved here in the GREEN step. */
export function mulberry32(_seed: number): () => number {
	return () => 0;
}
