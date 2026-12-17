/**
 * Pure Zod boundary schemas — imports nothing from `obsidian` so Phase 4's worker can use them.
 */
import * as z from 'zod/mini';

/** D-09: declared here (the boundary), re-exported unchanged from `src/types.ts`. */
export const AI_PROVIDERS = ['disabled', 'ollama', 'openai'] as const;

/** VIW-08: the closed set of settings profile identities (three presets plus manual `custom`). */
export const PROFILE_IDS = ['balanced', 'privacy', 'performance', 'custom'] as const;

/**
 * Plain `z.object` (unknown keys stripped), never a strict variant: persisted settings survive
 * app upgrades, so a field added in a future version must not reject a whole `data.json`.
 * Every leaf carries a catch default so one malformed value cannot discard the surrounding object,
 * and every section is wrapped by `section()` so a malformed section cannot either.
 */
const section = <T extends z.core.$ZodShape>(shape: T) =>
	z.pipe(
		z.transform((value) =>
			typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {},
		),
		z.object(shape),
	);

/**
 * One persisted AI timeout leaf: bounded into the pinned [3000, 60000] ms
 * budget range at parse (mirrors `clampBudgetMs` in ai/port.ts, duplicated
 * here so this boundary stays dependency-free), so a hand-edited or synced
 * huge/negative value can never wedge or instantly-fire a budget.
 */
const timeoutLeaf = (fallback: number) =>
	z.catch(
		z.pipe(
			z.number(),
			z.transform((value) =>
				Number.isFinite(value) ? Math.min(60000, Math.max(3000, Math.round(value))) : fallback,
			),
		),
		fallback,
	);

/**
 * The persisted settings boundary: every section and leaf carries a `.catch()` default, so a
 * malformed or partial `data.json` always parses to a complete settings object.
 */
export const settingsSchema = z.object({
	ai: section({
		enabled: z.catch(z.boolean(), false),
		provider: z.catch(z.enum(AI_PROVIDERS), 'disabled'),
		endpoint: z.catch(z.string(), 'http://localhost:11434'),
		model: z.catch(z.string(), 'nomic-embed-text'),
		// D-09: a REFERENCE to the SecretStorage entry, never the secret value.
		apiKeySecretId: z.catch(z.string(), ''),
		// D-08/sghk1: per-secret-id fallback records, each `sghk1:<base64>`. The byte layout is
		// [16B salt][12B IV][16B tag][ciphertext]; SALT_BYTES/IV_BYTES/TAG_BYTES/SEED_BYTES in
		// keychainService.ts are the source of truth, so a future format change stays an
		// additive migration.
		// CR-01: one malformed entry must never discard the other ids' records (data.json syncs
		// and is hand-editable), so recovery is per entry: keep only string values, and
		// normalize a non-object to an empty map. The transform is total, so z.record cannot fail.
		fallbackKeys: z.pipe(
			z.transform((value) =>
				typeof value === 'object' && value !== null && !Array.isArray(value)
					? Object.fromEntries(Object.entries(value).filter(([, entry]) => typeof entry === 'string'))
					: {},
			),
			z.record(z.string(), z.string()),
		),
		// D-08: base64 of the 32-byte PBKDF2 seed the fallback record is opened with, read and
		// written through the injected settings accessor in plan 03-04. This is non-secret
		// key-wrapping material, NOT the secret D-08/D-10 forbid in plaintext: exposing it only
		// reduces the fallback to decoration, which the first-use Notice already discloses.
		fallbackSeed: z.catch(z.nullable(z.string()), null),
		// Secondary tribunal route (same wire family as the primary): secret
		// ids only, never values, exactly like `apiKeySecretId` above.
		secondaryEndpoint: z.catch(z.string(), ''),
		secondaryModel: z.catch(z.string(), ''),
		secondaryApiKeySecretId: z.catch(z.string(), ''),
		// Per-route total budgets in ms; bounded to [3000, 60000] at parse
		// (see timeoutLeaf) and clamped again at composition.
		primaryTimeoutMs: timeoutLeaf(10000),
		secondaryTimeoutMs: timeoutLeaf(20000),
		validatorTimeoutMs: timeoutLeaf(15000),
		system1TimeoutMs: timeoutLeaf(10000),
		// Karpathy strict-boundary output filter ([ASSUMED A1], see ai/outputFilter.ts).
		strictOutputFilterEnabled: z.catch(z.boolean(), true),
		embeddingRoute: z.catch(z.string(), 'provider'),
		inPluginEmbeddingsEnabled: z.catch(z.boolean(), false),
		inPluginEmbeddingsPath: z.catch(z.string(), ''),
		inPluginModelId: z.catch(z.string(), 'Xenova/all-MiniLM-L6-v2'),
		system1Enabled: z.catch(z.boolean(), false),
		system1Endpoint: z.catch(z.string(), 'http://127.0.0.1:8017'),
		system1Model: z.catch(z.string(), 'rizzo-latest'),
		// System-1's OWN secret reference (empty = no auth header). It must
		// never fall back to the primary provider's key: the System-1
		// endpoint is free text and may be a different service entirely.
		system1ApiKeySecretId: z.catch(z.string(), ''),
	}),
	diagnostics: section({
		autoRunOnOpen: z.catch(z.boolean(), true),
		minScoreThreshold: z.catch(z.number(), 0.3),
	}),
	thresholds: section({
		minLinkDensity: z.catch(z.number(), 0.1),
		maxOrphanLinks: z.catch(z.number(), 5),
		// INF-11: 04-CONTEXT.md locks 2000 / 500 / true; tests/settings.test.ts pins these
		// defaults to SMALL_VAULT_CUTOFF and MAX_BATCH_SIZE in src/core/index/thresholds.ts.
		workerThreshold: z.catch(z.number(), 2000),
		maxBatchSize: z.catch(z.number(), 500),
		persistIndex: z.catch(z.boolean(), true),
	}),
	repair: section({
		// REP-07: the ignore list is synced settings, so it is untrusted on read and the
		// consumer caps it (IGNORE_MAX_PAIRS). Per-entry tolerance: one malformed element
		// is dropped, never the whole array - a hand-edited data.json must not clear it.
		// No parsePairs import here: this file stays obsidian-free; consumers normalize.
		ignoredPairs: z.pipe(
			z.catch(
				z.array(
					z.union([
						z.string(),
						z.object({ pair: z.string(), addedAt: z.number() }),
						z.transform(() => null),
					]),
				),
				[],
			),
			z.transform((entries) =>
				entries.flatMap((entry) =>
					entry === null ? [] : typeof entry === 'string' ? [{ pair: entry, addedAt: 0 }] : [entry],
				),
			),
		),
		// REP-12: sparse per-kind learned weights (synced settings, untrusted on read).
		// Per-entry tolerance like `ignoredPairs`/fallbackKeys: a non-finite or
		// non-numeric entry is dropped, finite entries are clamped to [0.1, 2.0]
		// (mirroring the tunables in core/repair/learning.ts - this file stays
		// obsidian-free and imports nothing from core), and an entry equal to the
		// neutral 1.0 is dropped so the record stays sparse. The write-path
		// canonicalizer (learning.ts) additionally restricts keys to known kinds;
		// on read, an unknown key is inert because scoring only looks up its own kind.
		learnedWeights: z.pipe(
			z.transform((value) => {
				if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
				const entries: [string, number][] = [];
				for (const [kind, entry] of Object.entries(value)) {
					if (typeof entry !== 'number' || !Number.isFinite(entry)) continue;
					const clamped = Math.min(2.0, Math.max(0.1, entry));
					if (clamped === 1) continue;
					entries.push([kind, clamped]);
				}
				return Object.fromEntries(entries);
			}),
			z.record(z.string(), z.number()),
		),
		// REP-09: downward tag-propagation tuning (synced settings, untrusted
		// on read). Optional at the leaf: absent means the planner defaults
		// apply ({threshold 0.8, exclusions moc/index/dashboard} - mirrored in
		// core/repair/planner.ts, which this file must not import). When
		// present, each leaf is sanitized independently so one malformed value
		// never discards its sibling: threshold clamps into [0, 1] (non-number
		// or non-finite falls back to 0.8), exclusions keep trimmed non-empty
		// strings only, lowercased and deduped (a non-array falls back to the
		// defaults).
		tagPropagation: z.optional(
			z.pipe(
				z.transform((value: unknown) => {
					const record =
						typeof value === 'object' && value !== null && !Array.isArray(value)
							? (value as Record<string, unknown>)
							: {};
					const rawThreshold = record['threshold'];
					const threshold =
						typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
							? Math.min(1, Math.max(0, rawThreshold))
							: 0.8;
					const rawExclusions = record['exclusions'];
					let exclusions: string[];
					if (Array.isArray(rawExclusions)) {
						const seen = new Set<string>();
						exclusions = [];
						for (const entry of rawExclusions) {
							if (typeof entry !== 'string') continue;
							const normalized = entry.trim().toLowerCase();
							if (normalized.length === 0 || seen.has(normalized)) continue;
							seen.add(normalized);
							exclusions.push(normalized);
						}
					} else {
						exclusions = ['moc', 'index', 'dashboard'];
					}
					return { threshold, exclusions };
				}),
				z.object({ threshold: z.number(), exclusions: z.array(z.string()) }),
			),
		),
	}),
	// VIW-08: profile identity is synced settings, so it is untrusted on read like every
	// other section. Declared here (the boundary) BEFORE any settings code persists these
	// leaves: plain `z.object` strips undeclared keys on every save, so an undeclared
	// profile leaf would be silently deleted by the first parse after a write (T-09-08).
	// `active` is a closed enum; `overrides` keeps only string control keys (a non-array
	// or a non-string entry can never discard the section); the two flags default empty.
	profile: section({
		active: z.catch(z.enum(PROFILE_IDS), 'balanced'),
		overrides: z.pipe(
			z.transform((value: unknown) =>
				Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [],
			),
			z.array(z.string()),
		),
		onboardingCompleted: z.catch(z.boolean(), false),
		exportFolder: z.catch(z.string(), ''),
	}),
});

/** A raw MetadataCache reference; `provenanceKey` is carried only by frontmatter links. */
export const edgeCandidateSchema = z.object({
	link: z.string(),
	original: z.string(),
	provenance: z.enum(['body', 'frontmatter', 'embed']),
	provenanceKey: z.optional(z.string()),
});

/** One raw link reference from the cache: linktext and the text as authored. */
const cachedReferenceShape = z.object({ link: z.string(), original: z.string() });

/**
 * WR-07/D-04b/IN-06: the raw `CachedMetadata` shape the adapter maps from, validated BEFORE
 * mapping so a corrupt cache (a truthy non-array link list, a null element, a malformed tags
 * entry) becomes a parse Result at the port instead of a `TypeError`. All arrays are optional
 * (03-RESEARCH P6): an empty cache `{}` and a cache without embeds/frontmatter links/tags are
 * normal. Plain `z.object` strips unknown keys; required string leaves keep junk candidates out
 * (the `edgeCandidateSchema` parse stays as a second gate).
 */
export const cachedMetadataShapeSchema = z.object({
	links: z.optional(z.array(cachedReferenceShape)),
	embeds: z.optional(z.array(cachedReferenceShape)),
	frontmatterLinks: z.optional(z.array(z.extend(cachedReferenceShape, { key: z.string() }))),
	tags: z.optional(z.array(z.object({ tag: z.string() }))),
	// HeadingCache entries carry `{ heading, level }` (a `name` spelling is
	// tolerated too). Per-entry tolerance like the settings lists above: one
	// malformed entry (non-string name, negative level, non-object) drops
	// without failing the whole cache shape, so siblings survive.
	headings: z.optional(
		z.pipe(
			z.transform((value: unknown) =>
				(Array.isArray(value) ? value : []).flatMap((entry) => {
					if (typeof entry !== 'object' || entry === null) return [];
					const record = entry as Record<string, unknown>;
					const heading = record['heading'] ?? record['name'];
					const level = record['level'];
					if (typeof heading !== 'string') return [];
					if (typeof level !== 'number' || !Number.isFinite(level) || level < 0) return [];
					return [{ heading, level }];
				}),
			),
			z.array(z.object({ heading: z.string(), level: z.number() })),
		),
	),
});

/** D-01/REP-17: confidence is bounded at the boundary rather than by convention. */
export const typedEdgeSchema = z.object({
	source: z.string(),
	target: z.nullable(z.string()),
	kind: z.enum(['explicit', 'semantic', 'inferred', 'ai_generated']),
	confidence: z.number().check(z.minimum(0), z.maximum(1)),
	linktext: z.string(),
	provenance: z.enum(['body', 'frontmatter', 'embed', 'integration']),
	provenanceKey: z.optional(z.string()),
	resolved: z.boolean(),
	unresolvedKind: z.optional(z.enum(['doc', 'file', 'external'])),
});

/**
 * The ONLY raw JSON-decoding site in the codebase (INF-10): no other module parses external data.
 * A corrupt string, a non-object and a Zod failure all return `fallback` — never a throw — and
 * report a single joined message through `onError`.
 */
export function parseJsonSafe<T>(
	raw: unknown,
	schema: z.ZodMiniType<T>,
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
