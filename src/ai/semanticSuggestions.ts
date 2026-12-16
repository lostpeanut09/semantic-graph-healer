/**
 * Semantic suggestions (AIS-07/AIS-08, hub anchors AIS-11): anchored
 * proximity discovery for the active note and cross-thematic pairing of
 * Louvain communities, over cache-first embeddings of content-aware text.
 *
 * Candidates are never all-pairs: proximity scores only hub anchors, the
 * active note's community and its folder (capped at
 * {@link SEMANTIC_CANDIDATE_CAP}); cross-thematic scores community
 * centroids, never note pairs. Results map onto the existing suggestion
 * kinds - proximity onto `add-outgoing-links` carrying the `semantic`
 * typed-edge marker, cross-thematic onto `strengthen-bridge` naming both
 * communities - so no closed union grows and no new AI-to-vault write path
 * exists: callers surface the top suggestion through the existing review,
 * confirmation-modal and apply seam. Absent an embed-capable provider the
 * factory leaves the service undefined and no builder is ever constructed.
 */
import { clamp01, finiteOrZero, round3 } from '../core/detection/constants';
import type { AnalysisReport } from '../core/analysis/types';
import type { Suggestion, TopologicalMetricRecord } from '../core/detection/types';
import { compareCodeUnits } from '../model/hash';
import type { NoteFacts } from '../model/noteFacts';
import { buildEmbeddingText } from './contentAware';
import type { EmbeddingCache } from './embeddingCache';
import { clampBudgetMs, raceWithTimeout, type AiProviderPort } from './port';
import {
	SEMANTIC_CANDIDATE_CAP,
	centroidOf,
	cosineSimilarity,
	cosineTopK,
	hubAnchors,
} from './similarity';

/** Cross-thematic starting threshold `[ASSUMED A3]`: centroid cosine at/above pairs communities. */
export const CROSS_THEMATIC_THRESHOLD = 0.5;

/** Default proximity list length returned to the surfacing command. */
export const PROXIMITY_DEFAULT_K = 5;

/** Default embed-leg budget (ms) for one builder batch when deps name none. */
export const EMBED_TIMEOUT_MS = 30000;

/**
 * Minimum cosine for a proximity hit to surface `[ASSUMED]`: below this a
 * "close note" is noise (a 0.0004 cosine must never reach the review
 * modal), and the explanation states the floor it cleared.
 */
export const PROXIMITY_MIN_SIMILARITY = 0.2;

/** Why a builder returned no candidates, for typed command Notices. */
export type SemanticEmptyReason =
	| 'no-facts'
	| 'no-report'
	| 'no-candidates'
	| 'no-communities'
	| 'embed-failed'
	| 'below-threshold';

/** Texts per embed request: one giant batch past provider limits collapses to silence. */
const EMBED_CHUNK_SIZE = 64;

/** Concurrent excerpt reads per slice: sequential 512 reads are a hang risk, unbounded is a stampede. */
const EXCERPT_READ_CONCURRENCY = 16;

/** Dependencies bound by name at composition (see main.ts wiring). */
export interface SemanticSuggestionsDeps {
	/** The embed port (chat/embed split); `modelId === ''` means unconfigured. */
	port: AiProviderPort;
	/** The device-local embedding cache instance, late-bound when it opens. */
	cache: EmbeddingCache | null;
	/** Sanitized facts per path; `undefined` reads as unavailable. */
	factsByPath: (path: string) => NoteFacts | undefined;
	/** Scoped excerpt text per explicitly requested path ('' when unavailable). */
	excerptText: (path: string) => Promise<string>;
	/** The latest analysis report supplier (hub anchors, communities, betweenness). */
	metricsSupplier: () => Promise<AnalysisReport | null>;
	/** Embed-leg budget (ms) for one batch; clamped, absent uses {@link EMBED_TIMEOUT_MS}. */
	embedTimeoutMs?: number;
}

/** One proximity hit for the active note. */
export interface ProximityCandidate {
	readonly activePath: string;
	readonly path: string;
	readonly score: number;
	readonly explanation: string;
	readonly suggestion: Suggestion;
}

/** One cross-thematic community pairing. */
export interface CrossThematicCandidate {
	readonly communities: readonly [number, number];
	readonly score: number;
	readonly bridgeNote: string | null;
	readonly explanation: string;
	readonly suggestion: Suggestion;
}

/**
 * Builds the service only for an embed-capable configuration: a null deps
 * bundle or a port with no model id (the disabled route) leaves the service
 * undefined, and no builder is constructed or called.
 */
export function buildSemanticSuggestionsService(
	deps: SemanticSuggestionsDeps | null,
): SemanticSuggestionsService | null {
	if (deps === null || deps.port.modelId === '') return null;
	return new SemanticSuggestionsService(deps);
}

/**
 * Anchored semantic discovery (AIS-07/AIS-08): proximity over hub/community/
 * folder anchors and cross-thematic community pairing over centroids, both
 * cache-first and budget-bounded, mapping onto existing suggestion kinds
 * for the shared review/apply seam. Degraded legs yield typed empty
 * reasons, never throws and never all-pairs fallbacks.
 */
export class SemanticSuggestionsService {
	/** Typed reason for the last empty proximity result (null when it found candidates). */
	lastProximityEmptyReason: SemanticEmptyReason | null = null;
	/** Typed reason for the last empty cross-thematic result (null when it paired communities). */
	lastCrossThematicEmptyReason: SemanticEmptyReason | null = null;

	private cache: EmbeddingCache | null;

	constructor(private readonly deps: SemanticSuggestionsDeps) {
		this.cache = deps.cache;
	}

	/** Late-binds the embedding cache once it opens (composition order in main). */
	attachCache(cache: EmbeddingCache): void {
		this.cache = cache;
	}

	/** Embeds one bounded chunk (cache-first), racing the whole leg per chunk. */
	private async embedChunk(texts: readonly string[]): Promise<Float32Array[] | null> {
		const budget = clampBudgetMs(this.deps.embedTimeoutMs, EMBED_TIMEOUT_MS);
		const raced = await raceWithTimeout(
			this.cache === null
				? this.deps.port.embed(texts)
				: this.cache.getOrEmbed(this.deps.port, texts, budget),
			budget,
		);
		if (!raced.ok || !raced.value.ok || raced.value.value.length !== texts.length) return null;
		return [...raced.value.value];
	}

	/**
	 * Embeds `texts` in bounded chunks: a single 512-text batch (~1 MB of
	 * excerpt JSON) exceeds provider batch/payload limits and collapses to
	 * a silent empty list, so chunks of {@link EMBED_CHUNK_SIZE} go out
	 * sequentially and any chunk failure fails the whole leg typed.
	 */
	private async embedTexts(texts: readonly string[]): Promise<Float32Array[] | null> {
		if (texts.length === 0) return [];
		const vectors: Float32Array[] = [];
		for (let index = 0; index < texts.length; index += EMBED_CHUNK_SIZE) {
			const chunk = await this.embedChunk(texts.slice(index, index + EMBED_CHUNK_SIZE));
			if (chunk === null) return null;
			vectors.push(...chunk);
		}
		return vectors;
	}

	/**
	 * Embedding texts for `paths` with bounded excerpt-read concurrency,
	 * order preserved. Sequential reads over hundreds of candidates are a
	 * hang risk; unbounded parallelism is a vault-read stampede.
	 */
	private async boundedTexts(paths: readonly string[]): Promise<string[]> {
		const texts: string[] = [];
		for (let index = 0; index < paths.length; index += EXCERPT_READ_CONCURRENCY) {
			const slice = paths.slice(index, index + EXCERPT_READ_CONCURRENCY);
			texts.push(
				...(await Promise.all(
					slice.map(async (path) => this.textFor(path, this.deps.factsByPath(path))),
				)),
			);
		}
		return texts;
	}

	private async textFor(path: string, facts: NoteFacts | undefined): Promise<string> {
		let excerpt = '';
		try {
			excerpt = await this.deps.excerptText(path);
		} catch {
			excerpt = '';
		}
		return buildEmbeddingText(facts, excerpt).text;
	}

	private anchoredCandidates(
		activePath: string,
		activeFacts: NoteFacts,
		metrics: readonly TopologicalMetricRecord[],
	): string[] {
		const ordered: string[] = [];
		const seen = new Set<string>([activePath]);
		const offer = (path: string): void => {
			if (seen.has(path)) return;
			seen.add(path);
			ordered.push(path);
		};
		// Hub anchors first (PageRank order), then same-community, then same-folder.
		for (const path of hubAnchors(metrics)) offer(path);
		const activeMetric = metrics.find((entry) => entry.path === activePath);
		if (activeMetric !== undefined && activeMetric.community !== null) {
			const community = activeMetric.community;
			const members = metrics
				.filter((entry) => entry.community === community)
				.map((entry) => entry.path)
				.sort(compareCodeUnits);
			for (const path of members) offer(path);
		}
		const folderMembers = metrics
			.map((entry) => entry.path)
			.filter((path) => path !== activePath)
			.sort(compareCodeUnits)
			.filter((path) => this.deps.factsByPath(path)?.folder === activeFacts.folder);
		for (const path of folderMembers) offer(path);
		return ordered.slice(0, SEMANTIC_CANDIDATE_CAP);
	}

	/**
	 * Ranked semantically-close notes for the active note, from the anchored
	 * subset only: the active note itself is excluded, scores are clamped to
	 * [0, 1] in canonical (score desc, path asc) order, and any degraded leg
	 * (no facts, no report, embed failure) yields an empty list - never a
	 * throw and never an all-pairs fallback.
	 */
	async proximityFor(activePath: string, k: number = PROXIMITY_DEFAULT_K): Promise<ProximityCandidate[]> {
		this.lastProximityEmptyReason = null;
		try {
			const activeFacts = this.deps.factsByPath(activePath);
			if (activeFacts === undefined) {
				this.lastProximityEmptyReason = 'no-facts';
				return [];
			}
			const report = await this.deps.metricsSupplier().catch(() => null);
			if (report === null) {
				this.lastProximityEmptyReason = 'no-report';
				return [];
			}
			const candidates = this.anchoredCandidates(activePath, activeFacts, report.metrics);
			const candidateTexts = await this.boundedTexts(candidates);
			const texts: string[] = [await this.textFor(activePath, activeFacts)];
			const paths: string[] = [];
			for (let index = 0; index < candidates.length; index += 1) {
				const text = candidateTexts[index] as string;
				if (text === '') continue;
				texts.push(text);
				paths.push(candidates[index] as string);
			}
			if (paths.length === 0) {
				this.lastProximityEmptyReason = 'no-candidates';
				return [];
			}
			const vectors = await this.embedTexts(texts);
			if (vectors === null || vectors.length === 0) {
				this.lastProximityEmptyReason = 'embed-failed';
				return [];
			}
			const query = vectors[0] as Float32Array;
			if (query.length === 0) {
				this.lastProximityEmptyReason = 'embed-failed';
				return [];
			}
			const scored = await cosineTopK(
				query,
				paths.map((path, index) => ({ path, vector: vectors[index + 1] as Float32Array })),
				k,
			);
			const hits = scored.filter((entry) => entry.score >= PROXIMITY_MIN_SIMILARITY);
			if (hits.length === 0) {
				this.lastProximityEmptyReason = 'below-threshold';
				return [];
			}
			return hits.map((entry) => {
				const score = round3(clamp01(finiteOrZero(entry.score)));
				return {
					activePath,
					path: entry.path,
					score,
					explanation: `Semantically close to ${activePath} (similarity ${score.toFixed(3)}; minimum ${PROXIMITY_MIN_SIMILARITY.toFixed(3)}).`,
					suggestion: {
						kind: 'add-outgoing-links' as const,
						payload: {
							note: activePath,
							inboundSample: [entry.path],
							edgeKind: 'semantic',
							score,
						},
					},
				};
			});
		} catch {
			this.lastProximityEmptyReason ??= 'no-candidates';
			return [];
		}
	}

	/**
	 * Community pairings whose centroid cosine clears
	 * {@link CROSS_THEMATIC_THRESHOLD}: per-community centroids from
	 * cache-first member vectors (budget-capped, deterministic order), the
	 * highest-betweenness bridge note from the report's centrality records
	 * attached when present, and an empty list whenever vectors or
	 * communities are absent - never an all-pairs fallback.
	 */
	async crossThematicCandidates(report: AnalysisReport): Promise<CrossThematicCandidate[]> {
		this.lastCrossThematicEmptyReason = null;
		try {
			const groups = new Map<number, string[]>();
			for (const entry of report.metrics) {
				if (entry.community === null) continue;
				const members = groups.get(entry.community) ?? [];
				members.push(entry.path);
				groups.set(entry.community, members);
			}
			if (groups.size < 2) {
				this.lastCrossThematicEmptyReason = 'no-communities';
				return [];
			}
			const communities = [...groups.keys()].sort((a, b) => a - b);
			for (const members of groups.values()) members.sort(compareCodeUnits);

			// Member selection under one deterministic budget, allocated
			// ROUND-ROBIN: one member per community per pass, so every
			// community gets a centroid sample before any community gets a
			// second member. Community-by-community spending starved every
			// later community on vaults where early ones exceed the budget.
			const selected: string[] = [];
			const maxMembers = Math.max(0, ...communities.map((community) => (groups.get(community) as string[]).length));
			roundRobin: for (let pass = 0; pass < maxMembers; pass += 1) {
				for (const community of communities) {
					if (selected.length >= SEMANTIC_CANDIDATE_CAP) break roundRobin;
					const path = (groups.get(community) as string[])[pass];
					if (path !== undefined) selected.push(path);
				}
			}
			const selectedTexts = await this.boundedTexts(selected);
			const memberTexts = new Map<string, string>();
			for (let index = 0; index < selected.length; index += 1) {
				const text = selectedTexts[index] as string;
				if (text !== '') memberTexts.set(selected[index] as string, text);
			}
			if (memberTexts.size === 0) {
				this.lastCrossThematicEmptyReason = 'no-candidates';
				return [];
			}
			const paths = [...memberTexts.keys()];
			const vectors = await this.embedTexts(paths.map((path) => memberTexts.get(path) as string));
			if (vectors === null) {
				this.lastCrossThematicEmptyReason = 'embed-failed';
				return [];
			}
			const vectorByPath = new Map(paths.map((path, index) => [path, vectors[index] as Float32Array]));

			const centroids = new Map<number, Float32Array>();
			for (const community of communities) {
				const members = (groups.get(community) as string[])
					.map((path) => vectorByPath.get(path))
					.filter((vector): vector is Float32Array => vector !== undefined);
				const centroid = centroidOf(members);
				if (centroid !== null) centroids.set(community, centroid);
			}
			if (centroids.size < 2) {
				this.lastCrossThematicEmptyReason = 'no-candidates';
				return [];
			}

			const betweenness = new Map<string, number>();
			for (const entry of report.centrality) {
				if (Number.isFinite(entry.betweenness)) betweenness.set(entry.path, entry.betweenness);
			}
			if (betweenness.size === 0) {
				for (const entry of report.metrics) {
					if (entry.betweenness !== undefined && Number.isFinite(entry.betweenness)) {
						betweenness.set(entry.path, entry.betweenness);
					}
				}
			}
			const bridgeFor = (a: number, b: number): string | null => {
				const pool = [...(groups.get(a) as string[]), ...(groups.get(b) as string[])];
				let best: string | null = null;
				let bestScore = Number.NEGATIVE_INFINITY;
				for (const path of [...pool].sort(compareCodeUnits)) {
					const score = betweenness.get(path);
					if (score === undefined) continue;
					if (score > bestScore) {
						best = path;
						bestScore = score;
					}
				}
				return best;
			};

			const usable = [...centroids.keys()].sort((x, y) => x - y);
			const results: { raw: number; candidate: CrossThematicCandidate }[] = [];
			for (let i = 0; i < usable.length; i += 1) {
				for (let j = i + 1; j < usable.length; j += 1) {
					const a = usable[i] as number;
					const b = usable[j] as number;
					const cosine = cosineSimilarity(
						centroids.get(a) as Float32Array,
						centroids.get(b) as Float32Array,
					);
					if (cosine < CROSS_THEMATIC_THRESHOLD) continue;
					const score = round3(clamp01(finiteOrZero(cosine)));
					const bridgeNote = bridgeFor(a, b);
					const firstMember = (groups.get(a) as string[])[0] as string;
					const membersA = groups.get(a) as string[];
					const membersB = groups.get(b) as string[];
					const source = bridgeNote ?? firstMember;
					const targetPool =
						bridgeNote !== null && membersB.includes(bridgeNote) ? membersA : membersB;
					const target = targetPool.find((path) => path !== source) ?? source;
					results.push({
						raw: cosine,
						candidate: {
							communities: [a, b],
							score,
							bridgeNote,
							explanation:
								bridgeNote === null
									? `Communities ${a} and ${b} are semantically close (similarity ${score.toFixed(3)}).`
									: `Communities ${a} and ${b} are semantically close (similarity ${score.toFixed(3)}); ${bridgeNote} bridges them.`,
							suggestion: {
								kind: 'strengthen-bridge' as const,
								payload: {
									note: bridgeNote ?? firstMember,
									target,
									components: [a, b],
									communities: [a, b],
									score,
									bridgeNote,
								},
							},
						},
					});
				}
			}
			results.sort(
				(x, y) =>
					y.raw - x.raw ||
					x.candidate.communities[0] - y.candidate.communities[0] ||
					x.candidate.communities[1] - y.candidate.communities[1],
			);
			if (results.length === 0) this.lastCrossThematicEmptyReason = 'below-threshold';
			return results.map((entry) => entry.candidate);
		} catch {
			this.lastCrossThematicEmptyReason ??= 'no-candidates';
			return [];
		}
	}
}
