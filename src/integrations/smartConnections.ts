/**
 * Optional Smart Connections similarity adapter (INT-03), Smart Environment v3.
 *
 * Smart Connections is optional and capability-detected: this module never
 * imports the plugin. `CapabilityMatrix.hasSmartSimilarity()` is the gate, and
 * the similarity surfaces are read structurally through guarded helpers in the
 * same path order Phase 10's deep probe uses (`env`, `main`, `plugin`,
 * `instance`, `globalThis.smart_env`; `loaded:false` groups skipped). Every
 * foreign result is normalized through zod to plain clamped `{path, score}`
 * matches - self and unresolved entries dropped, deterministic ordering, a
 * bounded limit - so only plain data escapes.
 *
 * A second, read-only path covers legacy inline-vector `.smart-env` layouts
 * through an injected {@link HiddenVaultReader} (hidden folders are invisible
 * to the Vault API): bounded per-file/file-count/total-byte reads, skip on
 * malformed or oversized input, and a typed `unsupported_layout` for the
 * externalized Smart Environment 4.x `mf_*` layout. Nothing here ever writes.
 *
 * Every call runs through the shared circuit breaker: a typed failure is
 * carried out of the protected operation as an internal Error so it counts
 * toward the consecutive-failure budget, then mapped back to the serializable
 * `IntegrationError` - no throw ever escapes the adapter. Similarity is
 * advisory only and never runs on the detection/analysis hot path.
 */
import * as z from 'zod/mini';
import { err, safeErrorMessage } from '../model/errors';
import type { CircuitBreaker } from './breaker';
import type {
	HiddenVaultReader,
	IntegrationError,
	IntegrationPort,
	IntegrationResult,
} from './ports';

const SMART_CONNECTIONS = 'smart-connections' as const;

/** Hidden Smart Environment directory at the vault root. */
/** Hidden Smart Connections data directory the ajson fallback reads. */
export const SMART_ENV_DIR = '.smart-env';

/** One normalized similarity hit: a vault-relative note path and a clamped score. */
export interface SmartSimilarityMatch {
	readonly path: string;
	readonly score: number;
}

/** Every hard cap the adapter applies to foreign surfaces and hidden files. */
export interface SmartConnectionsLimits {
	readonly maxFileBytes: number;
	readonly maxFiles: number;
	readonly totalBytes: number;
	readonly maxVectorDim: number;
	readonly maxRawResults: number;
	readonly defaultLimit: number;
	readonly maxLimit: number;
}

/** Production caps (T-12-11): 1 MB/file, 200 files, 8 MB total, 4096 dims, 500 raw, limit 1..50. */
export const SMART_CONNECTIONS_LIMITS: SmartConnectionsLimits = Object.freeze({
	maxFileBytes: 1_048_576,
	maxFiles: 200,
	totalBytes: 8_388_608,
	maxVectorDim: 4096,
	maxRawResults: 500,
	defaultLimit: 10,
	maxLimit: 50,
});

/** The capability gate: Phase 10's deep probe result, read-only. */
export interface SmartConnectionsGate {
	hasSmartSimilarity(): boolean;
}

/** Dependencies for the Smart Connections adapter: gate, plugin surface, reader, breaker. */
export interface SmartConnectionsAdapterDeps {
	readonly gate: SmartConnectionsGate;
	readonly plugin: unknown;
	readonly reader?: HiddenVaultReader;
	readonly breaker: CircuitBreaker;
	readonly limits?: Partial<SmartConnectionsLimits>;
}

/** The similarity port: identity, readiness probe and one read-only call. */
export interface SmartConnectionsAdapter extends IntegrationPort {
	readonly name: 'smart-connections';
	findSimilar(
		path: string,
		limit?: number,
	): Promise<IntegrationResult<readonly SmartSimilarityMatch[]>>;
}

/** Zod boundary for the four documented similarity result variants. */
const similarityEntrySchema = z.union([
	z.object({ path: z.string(), score: z.number() }),
	z.object({ key: z.string(), score: z.number() }),
	z.object({ item: z.object({ path: z.string() }), score: z.number() }),
	z.object({ item: z.object({ key: z.string() }), score: z.number() }),
]);

type SimilarityEntry = z.infer<typeof similarityEntrySchema>;

const requestedPathSchema = z.string().check(z.minLength(1));

/** Internal success/failure envelope: a typed IntegrationError, never a throw. */
type Attempt<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: IntegrationError };

/**
 * Internal carrier for a typed failure inside a breaker-protected operation:
 * throwing it makes the breaker count a real failure, and `mapAdapterError`
 * unwraps it back to the serializable IntegrationError before it can escape.
 */
class SmartConnectionsFailure extends Error {
	readonly integrationError: IntegrationError;

	constructor(integrationError: IntegrationError) {
		super(`${integrationError.kind}: ${SMART_CONNECTIONS}`);
		this.name = 'SmartConnectionsFailure';
		this.integrationError = integrationError;
	}
}

function fail(error: IntegrationError): never {
	throw new SmartConnectionsFailure(error);
}

function mapAdapterError(cause: unknown): IntegrationError {
	try {
		if (cause instanceof SmartConnectionsFailure) return cause.integrationError;
	} catch {
		// Hostile prototype: fall through to the guarded message mapper.
	}
	return unavailable(messageOf(cause));
}

function safeGet(value: unknown, key: string): unknown {
	try {
		if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
			return (value as Record<string, unknown>)[key];
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function isReachable(value: unknown): boolean {
	return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/** `Array.isArray` that a revoked proxy cannot turn into a throw. */
function isArrayValue(value: unknown): value is readonly unknown[] {
	try {
		return Array.isArray(value);
	} catch {
		return false;
	}
}

/** A length read that a hostile array proxy cannot turn into a throw. */
function arrayLength(value: readonly unknown[]): number {
	try {
		return value.length;
	} catch {
		return 0;
	}
}

/** One-line human text for an unknown cause without ever invoking hostile code. */
function messageOf(cause: unknown): string {
	const message = safeErrorMessage(cause);
	if (message !== null) return message;
	try {
		const json = JSON.stringify(cause);
		if (typeof json === 'string') return json.slice(0, 500);
	} catch {
		// Hostile toJSON/getter: fall through to the fixed text.
	}
	return 'unknown Smart Connections failure';
}

function parseError(path: string, issues: string[]): IntegrationError {
	return { kind: 'parse', adapter: SMART_CONNECTIONS, path, issues };
}

function unavailable(detail: string): IntegrationError {
	return { kind: 'unavailable', adapter: SMART_CONNECTIONS, detail };
}

function unsupportedLayout(reason: string): IntegrationError {
	return { kind: 'unsupported_layout', adapter: SMART_CONNECTIONS, reason };
}

/** Deterministic code-unit string order (locale-independent). */
function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Score descending, then path code units - the pinned deterministic order. */
function compareMatches(a: SmartSimilarityMatch, b: SmartSimilarityMatch): number {
	return a.score === b.score ? compareStrings(a.path, b.path) : b.score - a.score;
}

function clampScore(score: number): number {
	return Math.min(1, Math.max(0, score));
}

/** Clamps a requested limit into 1..maxLimit, defaulting to defaultLimit. */
function clampLimit(limit: number | undefined, limits: SmartConnectionsLimits): number {
	if (limit === undefined || Number.isNaN(limit)) return limits.defaultLimit;
	return Math.min(limits.maxLimit, Math.max(1, Math.trunc(limit)));
}

function pathOf(entry: SimilarityEntry): string {
	if ('path' in entry) return entry.path;
	if ('key' in entry) return entry.key;
	return 'path' in entry.item ? entry.item.path : entry.item.key;
}

/** Copies one entry's known fields into a plain candidate object for zod. */
function candidateOf(entry: unknown): unknown {
	const score = safeGet(entry, 'score');
	const path = safeGet(entry, 'path');
	if (path !== undefined) return { path, score };
	const key = safeGet(entry, 'key');
	if (key !== undefined) return { key, score };
	const item = safeGet(entry, 'item');
	const itemPath = safeGet(item, 'path');
	if (itemPath !== undefined) return { item: { path: itemPath }, score };
	const itemKey = safeGet(item, 'key');
	if (itemKey !== undefined) return { item: { key: itemKey }, score };
	return undefined;
}

/**
 * Normalizes one raw similarity result to plain matches: raw arrays are sliced
 * to `maxRawResults` before validation, entries go through the zod union,
 * self/empty paths and non-finite scores are dropped, scores are clamped to
 * [0,1], and the result is sorted then capped to the clamped limit. An empty
 * array is a valid `ok([])`; a non-array or a non-empty array with no valid
 * entry is a typed parse error.
 */
function normalizeMatches(
	raw: unknown,
	requestedPath: string,
	limit: number,
	limits: SmartConnectionsLimits,
): IntegrationResult<readonly SmartSimilarityMatch[]> {
	if (!isArrayValue(raw)) {
		return err(parseError('smart-connections:similarity', ['similarity result is not an array']));
	}
	const length = Math.min(arrayLength(raw), limits.maxRawResults);
	const matches: SmartSimilarityMatch[] = [];
	for (let index = 0; index < length; index += 1) {
		const parsed = similarityEntrySchema.safeParse(candidateOf(safeGet(raw, String(index))));
		if (!parsed.success) continue;
		const path = pathOf(parsed.data);
		if (path.trim() === '' || path === requestedPath) continue;
		if (!Number.isFinite(parsed.data.score)) continue;
		matches.push({ path, score: clampScore(parsed.data.score) });
	}
	if (matches.length === 0 && length > 0) {
		return err(parseError('smart-connections:similarity', ['no valid similarity entries']));
	}
	matches.sort(compareMatches);
	return { ok: true, value: matches.slice(0, limit) };
}

/** The pinned surface order inside one breaker-protected operation. */
const SURFACE_NAMES = ['find_connections', 'search', 'find', 'top_k', 'embeddings.top_k'] as const;

type SurfaceName = (typeof SURFACE_NAMES)[number];

interface SurfaceRef {
	readonly name: SurfaceName;
	readonly container: unknown;
	readonly receiver: unknown;
	readonly callable: (...args: unknown[]) => unknown;
}

/** Guarded read of one callable surface (embeddings.top_k nests one level deeper). */
function surfaceAt(container: unknown, name: SurfaceName): SurfaceRef | undefined {
	const receiver = name === 'embeddings.top_k' ? safeGet(container, 'embeddings') : container;
	const methodName = name === 'embeddings.top_k' ? 'top_k' : name;
	const callable = safeGet(receiver, methodName);
	if (typeof callable !== 'function') return undefined;
	return { name, container, receiver, callable: callable as (...args: unknown[]) => unknown };
}

/** Whether a container carries any callable similarity surface. */
function hasCallableSurface(container: unknown): boolean {
	return SURFACE_NAMES.some((name) => surfaceAt(container, name) !== undefined);
}

/**
 * Reachable `smart_sources` containers in the probe's path order, with the
 * same `loaded:false` group skip; every read is containment-guarded, so a
 * hostile getter reads as absent.
 */
function resolveSmartSourcesContainers(plugin: unknown): unknown[] {
	const env = safeGet(plugin, 'env');
	const main = safeGet(plugin, 'main');
	const instance = safeGet(plugin, 'instance');
	const windowSmartEnv = safeGet(globalThis, 'smart_env');
	const groups: Array<{ root: unknown; candidates: unknown[] }> = [
		{ root: env, candidates: [safeGet(env, 'smart_sources'), env] },
		{ root: main, candidates: [safeGet(main, 'smart_sources'), main] },
		{ root: plugin, candidates: [safeGet(plugin, 'smart_sources'), plugin] },
		{ root: instance, candidates: [safeGet(instance, 'smart_sources'), instance] },
		{
			root: windowSmartEnv,
			candidates: [safeGet(windowSmartEnv, 'smart_sources'), windowSmartEnv],
		},
	];
	const containers: unknown[] = [];
	for (const group of groups) {
		if (safeGet(group.root, 'loaded') === false) continue;
		for (const candidate of group.candidates) {
			if (!isReachable(candidate)) continue;
			if (safeGet(candidate, 'loaded') === false) continue;
			if (!containers.includes(candidate)) containers.push(candidate);
		}
	}
	return containers;
}

/** Bounded finite vector parse: caps the dimension and rejects non-finite components. */
function parseVector(value: unknown, limits: SmartConnectionsLimits): number[] | undefined {
	if (!isArrayValue(value)) return undefined;
	const length = arrayLength(value);
	if (length === 0 || length > limits.maxVectorDim) return undefined;
	const out: number[] = [];
	for (let index = 0; index < length; index += 1) {
		const component = safeGet(value, String(index));
		if (typeof component !== 'number' || !Number.isFinite(component)) return undefined;
		out.push(component);
	}
	return out;
}

/** Bounded finite vector for `path` read structurally from `container.items`. */
function vectorAt(
	container: unknown,
	path: string,
	limits: SmartConnectionsLimits,
): number[] | undefined {
	const item = safeGet(safeGet(container, 'items'), path);
	return parseVector(safeGet(item, 'vec'), limits);
}

/** Arguments for one surface; undefined when a vector surface has no usable vector. */
function surfaceArgs(
	surface: SurfaceRef,
	path: string,
	limit: number,
	limits: SmartConnectionsLimits,
): unknown[] | undefined {
	switch (surface.name) {
		case 'find_connections':
			return [path];
		case 'search':
			return [path, { limit }];
		case 'find':
			return [{ query: path, limit }];
		case 'top_k':
		case 'embeddings.top_k': {
			const vec = vectorAt(surface.container, path, limits);
			return vec === undefined ? undefined : [{ vec, k: limit }];
		}
	}
}

/**
 * Walks the five surfaces in the pinned order across every reachable
 * container: a surface that throws or returns an unusable shape is recorded
 * and the next one is tried; the first normalizable array wins.
 */
async function tryEnvSurfaces(
	plugin: unknown,
	requestedPath: string,
	limit: number,
	limits: SmartConnectionsLimits,
): Promise<Attempt<readonly SmartSimilarityMatch[]>> {
	const containers = resolveSmartSourcesContainers(plugin);
	if (containers.length === 0) {
		return { ok: false, error: unavailable('Smart Connections environment surface is unavailable') };
	}
	let lastError: IntegrationError | null = null;
	for (const name of SURFACE_NAMES) {
		for (const container of containers) {
			const surface = surfaceAt(container, name);
			if (surface === undefined) continue;
			const args = surfaceArgs(surface, requestedPath, limit, limits);
			if (args === undefined) continue;
			let raw: unknown;
			try {
				raw = await Promise.resolve().then(() =>
					surface.callable.apply(surface.receiver, args),
				);
			} catch (cause) {
				lastError = unavailable(messageOf(cause));
				continue;
			}
			const normalized = normalizeMatches(raw, requestedPath, limit, limits);
			if (normalized.ok) return { ok: true, value: normalized.value };
			lastError = normalized.error;
		}
	}
	return {
		ok: false,
		error: lastError ?? unavailable('Smart Connections similarity surfaces are unavailable'),
	};
}

/** Reads the gate defensively: a throwing gate is simply not ready. */
function gateReady(gate: SmartConnectionsGate): boolean {
	try {
		return gate.hasSmartSimilarity() === true;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Bounded read-only .smart-env inline-vector fallback (T-12-11, T-12-12)
// ---------------------------------------------------------------------------

/** Files read and bytes consumed so far by one fallback call. */
interface ReadCaps {
	filesRead: number;
	bytesRead: number;
}

/** Last path segment of a '/'-separated hidden path. */
function baseName(path: string): string {
	const segments = path.split('/');
	return segments[segments.length - 1] ?? path;
}

/** Bounded copy of a string list from an untrusted listing value. */
function stringList(value: unknown): string[] {
	if (!isArrayValue(value)) return [];
	const length = Math.min(arrayLength(value), 10_000);
	const out: string[] = [];
	for (let index = 0; index < length; index += 1) {
		const entry = safeGet(value, String(index));
		if (typeof entry === 'string') out.push(entry);
	}
	return out;
}

/** One inline vector plus the model id that produced it: embedding spaces never mix. */
interface NoteVector {
	readonly model: string;
	readonly vec: number[];
}

/**
 * First valid inline vector in an `embeddings` map: model ids are visited in
 * code-unit order and the first `{vec: number[]}` that passes the dimension and
 * finiteness caps wins.
 */
function firstVector(
	embeddings: unknown,
	limits: SmartConnectionsLimits,
): NoteVector | undefined {
	if (!isReachable(embeddings)) return undefined;
	let keys: string[];
	try {
		keys = Object.keys(embeddings as object).sort(compareStrings);
	} catch {
		return undefined;
	}
	for (const key of keys) {
		const vec = parseVector(safeGet(safeGet(embeddings, key), 'vec'), limits);
		if (vec !== undefined) return { model: key, vec };
	}
	return undefined;
}

/**
 * Collects inline vectors from one parsed ajson payload: either one
 * `{key|path, embeddings}` record or a record map keyed by note path. Only
 * bounded validated vectors enter the map, and the first vector per note wins.
 */
function extractVectors(
	value: unknown,
	into: Map<string, NoteVector>,
	limits: SmartConnectionsLimits,
): void {
	if (!isReachable(value) || isArrayValue(value)) return;
	const key = safeGet(value, 'key');
	const path = safeGet(value, 'path');
	const direct = typeof key === 'string' ? key : typeof path === 'string' ? path : undefined;
	if (direct !== undefined) {
		const vector = firstVector(safeGet(value, 'embeddings'), limits);
		if (vector !== undefined && !into.has(direct)) into.set(direct, vector);
		return;
	}
	let keys: string[];
	try {
		keys = Object.keys(value as object);
	} catch {
		return;
	}
	for (const recordKey of keys) {
		if (recordKey === 'embeddings' || recordKey === 'key' || recordKey === 'path') continue;
		const vector = firstVector(safeGet(safeGet(value, recordKey), 'embeddings'), limits);
		if (vector !== undefined && !into.has(recordKey)) into.set(recordKey, vector);
	}
}

/**
 * Reads a bounded, sorted set of ajson files into the vector map: stops at the
 * file-count cap, skips files over the per-file cap, stops at the total-byte
 * budget, and skips any file that fails to parse.
 */
async function readAjsonFiles(
	reader: HiddenVaultReader,
	paths: readonly string[],
	into: Map<string, NoteVector>,
	limits: SmartConnectionsLimits,
	caps: ReadCaps,
): Promise<void> {
	for (const path of [...paths].sort(compareStrings)) {
		if (caps.filesRead >= limits.maxFiles) return;
		const stat = await reader.stat(path);
		const size = safeGet(stat, 'size');
		if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) continue;
		if (size > limits.maxFileBytes) continue;
		if (caps.bytesRead + size > limits.totalBytes) return;
		const text = await reader.read(path);
		caps.filesRead += 1;
		caps.bytesRead += size;
		let parsed: unknown;
		try {
			parsed = JSON.parse(text) as unknown;
		} catch {
			continue;
		}
		extractVectors(parsed, into, limits);
	}
}

/** Cosine similarity clamped to [0,1] later; mismatched or zero vectors score 0. */
function cosine(a: readonly number[], b: readonly number[]): number {
	if (a.length !== b.length || a.length === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let index = 0; index < a.length; index += 1) {
		const av = a[index] ?? 0;
		const bv = b[index] ?? 0;
		dot += av * bv;
		normA += av * av;
		normB += bv * bv;
	}
	const denominator = Math.sqrt(normA) * Math.sqrt(normB);
	if (denominator === 0 || !Number.isFinite(denominator)) return 0;
	const value = dot / denominator;
	return Number.isFinite(value) ? value : 0;
}

/**
 * Bounded read-only fallback over the hidden `.smart-env` directory: legacy
 * inline-vector layouts only. An externalized Smart Environment 4.x layout
 * (`smart_env.json`, a `smart_sources` folder or `mf_*` files) is a typed
 * `unsupported_layout` with no binary read attempted; an absent directory,
 * a missing requested vector or a failing reader is a typed `unavailable`.
 * Every access is `exists`/`stat`/`list`/`read` - the port has no write method.
 */
async function readAjsonFallback(
	reader: HiddenVaultReader,
	requestedPath: string,
	limit: number,
	limits: SmartConnectionsLimits,
): Promise<Attempt<readonly SmartSimilarityMatch[]>> {
	try {
		const rootExists = await reader.exists(SMART_ENV_DIR);
		if (!rootExists) return { ok: false, error: unavailable('no .smart-env directory') };
		const root = await reader.list(SMART_ENV_DIR);
		const fileNames = stringList(safeGet(root, 'files')).map(baseName);
		const folderNames = stringList(safeGet(root, 'folders')).map(baseName);
		const externalized =
			fileNames.includes('smart_env.json') ||
			folderNames.includes('smart_sources') ||
			fileNames.some((name) => name.startsWith('mf_'));
		if (externalized) {
			return {
				ok: false,
				error: unsupportedLayout('externalized Smart Environment 4.x vector layout'),
			};
		}
		const vectors = new Map<string, NoteVector>();
		const caps: ReadCaps = { filesRead: 0, bytesRead: 0 };
		if (folderNames.includes('multi')) {
			const multi = await reader.list(`${SMART_ENV_DIR}/multi`);
			const ajsonFiles = stringList(safeGet(multi, 'files')).filter((file) =>
				file.endsWith('.ajson'),
			);
			await readAjsonFiles(reader, ajsonFiles, vectors, limits, caps);
		}
		for (const single of ['smart_sources.ajson', 'smart_sources.json']) {
			if (!fileNames.includes(single)) continue;
			await readAjsonFiles(reader, [`${SMART_ENV_DIR}/${single}`], vectors, limits, caps);
		}
		const requested = vectors.get(requestedPath);
		if (requested === undefined) {
			return { ok: false, error: unavailable('no inline vector for the requested note') };
		}
		const matches: SmartSimilarityMatch[] = [];
		for (const [path, entry] of vectors) {
			if (path === requestedPath || path.trim() === '') continue;
			// Different models embed into different spaces: their dimensions can
			// coincide, their similarity scores are meaningless.
			if (entry.model !== requested.model) continue;
			if (entry.vec.length !== requested.vec.length) continue;
			matches.push({ path, score: clampScore(cosine(requested.vec, entry.vec)) });
		}
		matches.sort(compareMatches);
		return { ok: true, value: matches.slice(0, limit) };
	} catch (cause) {
		return { ok: false, error: unavailable(messageOf(cause)) };
	}
}


class SmartConnectionsSimilarityAdapter implements SmartConnectionsAdapter {
	readonly name = SMART_CONNECTIONS;
	private readonly gate: SmartConnectionsGate;
	private readonly plugin: unknown;
	private readonly reader: HiddenVaultReader | undefined;
	private readonly breaker: CircuitBreaker;
	private readonly limits: SmartConnectionsLimits;

	constructor(deps: SmartConnectionsAdapterDeps) {
		this.gate = deps.gate;
		this.plugin = deps.plugin;
		this.reader = deps.reader;
		this.breaker = deps.breaker;
		this.limits = Object.freeze({ ...SMART_CONNECTIONS_LIMITS, ...deps.limits });
	}

	/**
	 * Ready when the gate sees a callable surface, or when a reader is injected
	 * for the hidden-file fallback (paywall-proof: the fallback needs no plugin).
	 */
	isAvailable(): boolean {
		if (this.reader !== undefined) return true;
		if (!gateReady(this.gate)) return false;
		return resolveSmartSourcesContainers(this.plugin).some(hasCallableSurface);
	}

	async findSimilar(
		path: string,
		limit?: number,
	): Promise<IntegrationResult<readonly SmartSimilarityMatch[]>> {
		const parsedPath = requestedPathSchema.safeParse(path);
		if (!parsedPath.success) {
			return err(
				parseError(
					'smart-connections:path',
					parsedPath.error.issues.map((issue) => issue.message),
				),
			);
		}
		const clamped = clampLimit(limit, this.limits);
		return this.breaker.execute<readonly SmartSimilarityMatch[]>(async () => {
			let lastError: IntegrationError | null = null;
			if (gateReady(this.gate)) {
				const envAttempt = await tryEnvSurfaces(
					this.plugin,
					parsedPath.data,
					clamped,
					this.limits,
				);
				if (envAttempt.ok) return envAttempt.value;
				lastError = envAttempt.error;
			}
			if (this.reader !== undefined) {
				const fallback = await readAjsonFallback(
					this.reader,
					parsedPath.data,
					clamped,
					this.limits,
				);
				if (fallback.ok) return fallback.value;
				lastError = fallback.error;
				if (fallback.error.kind === 'unsupported_layout') fail(fallback.error);
			}
			fail(lastError ?? unavailable('Smart Connections is unavailable'));
		}, mapAdapterError);
	}
}

/** Builds the breaker-wrapped Smart Connections similarity adapter. */
export function createSmartConnectionsAdapter(
	deps: SmartConnectionsAdapterDeps,
): SmartConnectionsAdapter {
	return new SmartConnectionsSimilarityAdapter(deps);
}
