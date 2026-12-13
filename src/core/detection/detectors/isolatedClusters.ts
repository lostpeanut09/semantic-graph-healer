/**
 * DET-14 Isolated cluster: every connected component of the undirected note
 * projection except the largest ("the vault's main body"), keeping size >= 2.
 *
 * RED stub: no cluster is reported yet, so the specification tests fail on
 * their planned assertions. GREEN reads the prepared components.
 */
import type { Detector, Finding } from '../types';

/** The isolated-cluster detector (stub). */
export const isolatedClusters: Detector = {
	id: 'isolated-cluster',
	detect(): Finding[] {
		return [];
	},
};
