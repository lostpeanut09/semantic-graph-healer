/**
 * Read-only Datacore enrichment adapter (INT-01, pinned tested line 0.1.29).
 *
 * Datacore is optional and capability-detected: this module never imports the
 * plugin, only reads a structural `plugin.api` surface, and every foreign value
 * it returns is treated as untrusted. `readPage(path)` copies a bounded page
 * projection out of Datacore's `MarkdownPage`-shaped object and validates the
 * plain result with zod; `tryQuery(query, limit)` calls only `tryQuery` (never
 * `query`, which throws on a parse error) and translates Datacore's
 * `{successful, value|error}` class pair into the project `Result` envelope.
 * Every call runs through the injected circuit breaker: a typed failure is
 * carried out of the protected operation as an internal Error so it counts
 * toward the breaker's consecutive-failure budget, then mapped back to the
 * serializable `IntegrationError` - no throw ever escapes the adapter.
 *
 * Enrichment only: the adapter exposes no edge or write surface, so Datacore
 * can never influence the graph (MetadataCache stays primary, INT-02).
 */
import * as z from 'zod/mini';
import { err } from '../model/errors';
import type { CircuitBreaker } from './breaker';
import type { IntegrationError, IntegrationPort, IntegrationResult } from './ports';

/** The one adapter name every error carries. */
const DATACORE = 'datacore' as const;

/**
 * The tested Datacore manifest line (0.1.x, pinned 0.1.29). Mirrors the
 * CapabilityMatrix probe regex; both surfaces must agree on the pinned line.
 */
const DATACORE_VERSION_LINE = /^0\.1(\.|$)/;

/** Hard caps on every value the adapter copies out of Datacore (T-12-09). */
export const DATACORE_LIMITS = Object.freeze({
	tags: 128,
	links: 256,
	inlineFieldKeys: 128,
	sections: 10_000,
	queryRows: 200,
	queryDefault: 50,
});

/** The bounded page projection the adapter returns: plain, serializable data only. */
export const datacorePageProjectionSchema = z.object({
	path: z.string(),
	tags: z.array(z.string()),
	links: z.array(z.object({ path: z.string(), type: z.optional(z.string()) })),
	inlineFieldKeys: z.array(z.string()),
	sectionCount: z.number().check(z.minimum(0)),
});

/** One page's bounded Datacore projection, validated from the foreign row. */
export type DatacorePageProjection = z.infer<typeof datacorePageProjectionSchema>;

/** The Datacore enrichment port: identity, readiness probe and two read-only calls. */
export interface DatacoreAdapter extends IntegrationPort {
	readonly name: 'datacore';
	readPage(path: string): Promise<IntegrationResult<DatacorePageProjection>>;
	tryQuery(query: string, limit?: number): Promise<IntegrationResult<readonly unknown[]>>;
}

/** Dependencies for the Datacore enrichment adapter: plugin surface and breaker. */
export interface DatacoreAdapterDeps {
	readonly plugin: unknown;
	readonly breaker: CircuitBreaker;
	/** Clock seam reserved for callers that also construct the breaker. */
	readonly now?: () => number;
}

/** One bounded projection field: a value or the parse issue that rejected it. */
type Bounded<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly issue: string };

/**
 * Internal carrier for a typed failure inside a breaker-protected operation:
 * throwing it makes the breaker count a real failure, and `mapAdapterError`
 * unwraps it back to the serializable IntegrationError before it can escape.
 */
class DatacoreFailure extends Error {
	readonly integrationError: IntegrationError;

	constructor(integrationError: IntegrationError) {
		super(`${integrationError.kind}: ${DATACORE}`);
		this.name = 'DatacoreFailure';
		this.integrationError = integrationError;
	}
}

function fail(error: IntegrationError): never {
	throw new DatacoreFailure(error);
}

function mapAdapterError(cause: unknown): IntegrationError {
	if (cause instanceof DatacoreFailure) return cause.integrationError;
	if (cause instanceof Error) return unavailable(cause.message);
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
	if (typeof cause === 'string') return cause;
	if (cause instanceof Error) return cause.message;
	try {
		const json = JSON.stringify(cause);
		if (typeof json === 'string') return json.slice(0, 500);
	} catch {
		// Hostile toJSON/getter: fall through to the fixed text.
	}
	return 'unknown Datacore failure';
}

function parseError(path: string, issues: string[]): IntegrationError {
	return { kind: 'parse', adapter: DATACORE, path, issues };
}

function unavailable(detail: string): IntegrationError {
	return { kind: 'unavailable', adapter: DATACORE, detail };
}

function boundedStringArray(value: unknown, cap: number, label: string): Bounded<string[]> {
	if (!isArrayValue(value)) return { ok: false, issue: `${label} is not an array` };
	const out: string[] = [];
	const length = Math.min(arrayLength(value), cap);
	for (let index = 0; index < length; index += 1) {
		const entry = safeGet(value, String(index));
		if (typeof entry !== 'string') return { ok: false, issue: `${label}[${index}] is not a string` };
		out.push(entry);
	}
	return { ok: true, value: out };
}

function boundedLinks(value: unknown, cap: number): Bounded<Array<{ path: string; type?: string }>> {
	if (!isArrayValue(value)) return { ok: false, issue: '$links is not an array' };
	const out: Array<{ path: string; type?: string }> = [];
	const length = Math.min(arrayLength(value), cap);
	for (let index = 0; index < length; index += 1) {
		const entry = safeGet(value, String(index));
		if (!isReachable(entry)) return { ok: false, issue: `$links[${index}] is not an object` };
		const path = safeGet(entry, 'path');
		if (typeof path !== 'string') {
			return { ok: false, issue: `$links[${index}].path is not a string` };
		}
		const type = safeGet(entry, 'type');
		out.push(typeof type === 'string' ? { path, type } : { path });
	}
	return { ok: true, value: out };
}

function boundedFieldKeys(value: unknown, cap: number): Bounded<string[]> {
	if (!isReachable(value)) return { ok: false, issue: '$infields is not an object' };
	let keys: string[];
	try {
		keys = Object.keys(value as object);
	} catch {
		return { ok: false, issue: '$infields keys are unreadable' };
	}
	return { ok: true, value: keys.slice(0, cap) };
}

function boundedSectionCount(value: unknown): Bounded<number> {
	if (!isArrayValue(value)) return { ok: false, issue: '$sections is not an array' };
	return { ok: true, value: Math.min(arrayLength(value), DATACORE_LIMITS.sections) };
}

/** Copies the bounded projection out of one foreign page value and validates it. */
function projectPage(path: string, raw: unknown): IntegrationResult<DatacorePageProjection> {
	if (!isReachable(raw)) return err(parseError(path, ['page is not an object']));
	const tags = boundedStringArray(safeGet(raw, '$tags'), DATACORE_LIMITS.tags, '$tags');
	if (!tags.ok) return err(parseError(path, [tags.issue]));
	const links = boundedLinks(safeGet(raw, '$links'), DATACORE_LIMITS.links);
	if (!links.ok) return err(parseError(path, [links.issue]));
	const inlineFieldKeys = boundedFieldKeys(
		safeGet(raw, '$infields'),
		DATACORE_LIMITS.inlineFieldKeys,
	);
	if (!inlineFieldKeys.ok) return err(parseError(path, [inlineFieldKeys.issue]));
	const sectionCount = boundedSectionCount(safeGet(raw, '$sections'));
	if (!sectionCount.ok) return err(parseError(path, [sectionCount.issue]));
	const parsed = datacorePageProjectionSchema.safeParse({
		path,
		tags: tags.value,
		links: links.value,
		inlineFieldKeys: inlineFieldKeys.value,
		sectionCount: sectionCount.value,
	});
	if (!parsed.success) {
		return err(parseError(path, parsed.error.issues.map((issue) => issue.message)));
	}
	return { ok: true, value: parsed.data };
}

/** Clamps a requested row limit into 1..200, defaulting to 50. */
function clampLimit(limit: number | undefined): number {
	if (limit === undefined || Number.isNaN(limit)) return DATACORE_LIMITS.queryDefault;
	const truncated = Math.trunc(limit);
	return Math.min(DATACORE_LIMITS.queryRows, Math.max(1, truncated));
}

const pagePathSchema = z.string().check(z.minLength(1));
const queryTextSchema = z.string().check(z.minLength(1));

class DatacoreEnrichmentAdapter implements DatacoreAdapter {
	readonly name = DATACORE;
	private readonly plugin: unknown;
	private readonly breaker: CircuitBreaker;

	constructor(deps: DatacoreAdapterDeps) {
		this.plugin = deps.plugin;
		this.breaker = deps.breaker;
	}

	/** Readiness probe: the pinned 0.1 line plus callable tryQuery and page. */
	isAvailable(): boolean {
		const version = safeGet(safeGet(this.plugin, 'manifest'), 'version');
		if (typeof version !== 'string' || !DATACORE_VERSION_LINE.test(version)) return false;
		const api = safeGet(this.plugin, 'api');
		return (
			typeof safeGet(api, 'tryQuery') === 'function' && typeof safeGet(api, 'page') === 'function'
		);
	}

	async readPage(path: string): Promise<IntegrationResult<DatacorePageProjection>> {
		const parsedPath = pagePathSchema.safeParse(path);
		if (!parsedPath.success) {
			return err(parseError('datacore:page', parsedPath.error.issues.map((issue) => issue.message)));
		}
		return this.breaker.execute<DatacorePageProjection>(async () => {
			const api = safeGet(this.plugin, 'api');
			const page = safeGet(api, 'page');
			if (!isReachable(api) || typeof page !== 'function') {
				fail(unavailable('Datacore page API is unavailable'));
			}
			let raw: unknown;
			try {
				raw = await (page as (target: string) => unknown).call(api, parsedPath.data);
			} catch (cause) {
				fail(unavailable(messageOf(cause)));
			}
			const projected = projectPage(parsedPath.data, raw);
			if (!projected.ok) fail(projected.error);
			return projected.value;
		}, mapAdapterError);
	}

	async tryQuery(query: string, limit?: number): Promise<IntegrationResult<readonly unknown[]>> {
		const parsedQuery = queryTextSchema.safeParse(query);
		if (!parsedQuery.success) {
			return err(parseError('datacore:query', parsedQuery.error.issues.map((issue) => issue.message)));
		}
		const clamped = clampLimit(limit);
		return this.breaker.execute<readonly unknown[]>(async () => {
			const api = safeGet(this.plugin, 'api');
			const tryQuery = safeGet(api, 'tryQuery');
			if (!isReachable(api) || typeof tryQuery !== 'function') {
				fail(unavailable('Datacore tryQuery API is unavailable'));
			}
			let result: unknown;
			try {
				result = await (tryQuery as (target: string) => unknown).call(api, parsedQuery.data);
			} catch (cause) {
				fail(unavailable(messageOf(cause)));
			}
			const successful = safeGet(result, 'successful');
			if (typeof successful !== 'boolean') {
				fail(parseError('datacore:query', ['result.successful is not a boolean']));
			}
			if (!successful) {
				fail({
					kind: 'query_failed',
					adapter: DATACORE,
					message: messageOf(safeGet(result, 'error')),
				});
			}
			const value = safeGet(result, 'value');
			if (!isArrayValue(value)) {
				fail(parseError('datacore:query', ['result.value is not an array']));
			}
			const rows: unknown[] = [];
			const length = Math.min(arrayLength(value), clamped);
			for (let index = 0; index < length; index += 1) {
				rows.push(safeGet(value, String(index)));
			}
			return rows;
		}, mapAdapterError);
	}
}

/** Builds the breaker-wrapped Datacore enrichment adapter. */
export function createDatacoreAdapter(deps: DatacoreAdapterDeps): DatacoreAdapter {
	return new DatacoreEnrichmentAdapter(deps);
}
