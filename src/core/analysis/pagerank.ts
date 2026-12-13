/**
 * RED stub for the ranking kernels (06-01 Task 1): the real power iteration,
 * authority cut and degree fallback replace these bodies in the GREEN commit.
 */
import {
	DEFAULT_ANALYSIS_CONSTANTS,
	type AnalysisConstants,
} from './constants';
import type { Csr } from './csr';
import type { AuthorityRecord } from './types';

/** RED stub: returns an all-zero vector. */
export function pageRank(
	csr: Csr,
	_constants: AnalysisConstants = DEFAULT_ANALYSIS_CONSTANTS,
): Float64Array {
	return new Float64Array(csr.paths.length);
}

/** RED stub: keeps no authority at all. */
export function topAuthorities(
	_csr: Csr,
	_rank: Float64Array,
	_share: number,
): AuthorityRecord[] {
	return [];
}

/** RED stub: returns an all-zero vector. */
export function degreeCentrality(csr: Csr): Float64Array {
	return new Float64Array(csr.paths.length);
}
