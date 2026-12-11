/**
 * Pure Zod boundary schemas — imports nothing from `obsidian` so Phase 4's worker can use them.
 */
import { z } from 'zod';

/** D-09: declared here (the boundary), re-exported unchanged from `src/types.ts`. */
export const AI_PROVIDERS = ['disabled', 'ollama', 'openai'] as const;

/**
 * Plain `z.object` (unknown keys stripped), never a strict variant: persisted settings survive
 * app upgrades, so a field added in a future version must not reject a whole `data.json`.
 * Every leaf carries `.catch()` so one malformed value cannot discard the surrounding object,
 * and every section is wrapped by `section()` so a malformed section cannot either.
 */
const section = <T extends z.ZodRawShape>(shape: T) =>
	z.preprocess(
		(value) => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}),
		z.object(shape),
	);

/**
 * The persisted settings boundary: every section and leaf carries a `.catch()` default, so a
 * malformed or partial `data.json` always parses to a complete settings object.
 */
export const settingsSchema = z.object({
	ai: section({
		enabled: z.boolean().catch(false),
		provider: z.enum(AI_PROVIDERS).catch('disabled'),
		endpoint: z.string().catch('http://localhost:11434'),
		model: z.string().catch('nomic-embed-text'),
		// D-09: a REFERENCE to the SecretStorage entry, never the secret value.
		apiKeySecretId: z.string().catch(''),
		// D-08/sghk1: per-secret-id fallback records, each `sghk1:<base64>`. The byte layout is
		// [16B salt][12B IV][16B tag][ciphertext]; SALT_BYTES/IV_BYTES/TAG_BYTES/SEED_BYTES in
		// keychainService.ts are the source of truth, so a future format change stays an
		// additive migration.
		// CR-01: one malformed entry must never discard the other ids' records (data.json syncs
		// and is hand-editable), so recovery is per entry: keep only string values, and
		// normalize a non-object to an empty map. The preprocess is total, so z.record cannot fail.
		fallbackKeys: z.preprocess(
			(value) =>
				typeof value === 'object' && value !== null && !Array.isArray(value)
					? Object.fromEntries(Object.entries(value).filter(([, entry]) => typeof entry === 'string'))
					: {},
			z.record(z.string(), z.string()),
		),
		// D-08: base64 of the 32-byte PBKDF2 seed the fallback record is opened with, read and
		// written through the injected settings accessor in plan 03-04. This is non-secret
		// key-wrapping material, NOT the secret D-08/D-10 forbid in plaintext: exposing it only
		// reduces the fallback to decoration, which the first-use Notice already discloses.
		fallbackSeed: z.string().nullable().catch(null),
	}),
	diagnostics: section({
		autoRunOnOpen: z.boolean().catch(true),
		minScoreThreshold: z.number().catch(0.3),
	}),
	thresholds: section({
		minLinkDensity: z.number().catch(0.1),
		maxOrphanLinks: z.number().catch(5),
	}),
});

/** A raw MetadataCache reference; `provenanceKey` is carried only by frontmatter links. */
export const edgeCandidateSchema = z.object({
	link: z.string(),
	original: z.string(),
	provenance: z.enum(['body', 'frontmatter', 'embed']),
	provenanceKey: z.string().optional(),
});

/** One raw link reference from the cache: linktext and the text as authored. */
const cachedReferenceShape = z.object({ link: z.string(), original: z.string() });

/**
 * WR-07/D-04b: the raw `CachedMetadata` shape the adapter maps from, validated BEFORE mapping so
 * a corrupt cache (a truthy non-array link list, a null element) becomes a parse Result at the
 * port instead of a `TypeError`. All three arrays are optional (03-RESEARCH P6): an empty cache
 * `{}` and a cache without embeds/frontmatter links are normal. Plain `z.object` strips unknown
 * keys; required string leaves keep junk candidates out (the `edgeCandidateSchema` parse stays as
 * a second gate).
 */
export const cachedMetadataShapeSchema = z.object({
	links: z.array(cachedReferenceShape).optional(),
	embeds: z.array(cachedReferenceShape).optional(),
	frontmatterLinks: z.array(cachedReferenceShape.extend({ key: z.string() })).optional(),
});

/** D-01/REP-17: confidence is bounded at the boundary rather than by convention. */
export const typedEdgeSchema = z.object({
	source: z.string(),
	target: z.string().nullable(),
	kind: z.enum(['explicit', 'semantic', 'inferred', 'ai_generated']),
	confidence: z.number().min(0).max(1),
	linktext: z.string(),
	provenance: z.enum(['body', 'frontmatter', 'embed']),
	provenanceKey: z.string().optional(),
	resolved: z.boolean(),
	unresolvedKind: z.enum(['doc', 'file', 'external']).optional(),
});

/**
 * The ONLY raw JSON-decoding site in the codebase (INF-10): no other module parses external data.
 * A corrupt string, a non-object and a Zod failure all return `fallback` — never a throw — and
 * report a single joined message through `onError`.
 */
export function parseJsonSafe<T>(
	raw: unknown,
	schema: z.ZodType<T>,
	fallback: T,
	onError?: (message: string) => void,
): T {
	let parsed: unknown = raw;
	if (typeof raw === 'string') {
		try {
			parsed = JSON.parse(raw);
		} catch {
			onError?.('settings JSON could not be parsed');
			return fallback;
		}
	}
	const result = schema.safeParse(parsed);
	if (!result.success) {
		onError?.(result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
		return fallback;
	}
	return result.data;
}
