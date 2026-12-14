/**
 * Deterministic synthetic vault for the index-pipeline benchmark: a seeded PRNG and a
 * generator that yields exactly `noteCount` files with a ring edge plus two random edges
 * each, so the responsiveness test measures the pass and not fixture noise.
 */
import type { IndexSnapshotFile } from '../../src/core/index/vaultIndexService';
import { mulberry32 } from '../../src/core/analysis/random';
import type { TypedEdge } from '../../src/model/graph';

/** One note's path: the fixture's only naming scheme. */
const pathFor = (position: number): string => `notes/${position}.md`;

/**
 * Builds `noteCount` snapshot files and their derived edges: note i links to (i+1)%n
 * (the ring) plus two seeded random targets. Same seed and count produce deep-equal output.
 */
export function generateSyntheticVault(
	noteCount: number,
	seed = 42,
): { files: IndexSnapshotFile[]; edges: Map<string, TypedEdge[]> } {
	const random = mulberry32(seed);
	const files: IndexSnapshotFile[] = [];
	const edges = new Map<string, TypedEdge[]>();
	for (let position = 0; position < noteCount; position += 1) {
		const source = pathFor(position);
		files.push({ path: source, mtime: position, size: 1 });
		const targets = [(position + 1) % noteCount, Math.floor(random() * noteCount), Math.floor(random() * noteCount)];
		edges.set(
			source,
			targets.map((target) => ({
				source,
				target: pathFor(target),
				kind: 'explicit',
				confidence: 1,
				linktext: `notes/${target}`,
				provenance: 'body',
				resolved: true,
			})),
		);
	}
	return { files, edges };
}
