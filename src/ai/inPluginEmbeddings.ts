/**
 * In-plugin embeddings route: an external-load seam only. The transformers
 * runtime and model weights are never bundled and never written to disk —
 * the injected loader dynamically imports the module from the user-owned
 * folder (path route) or the pinned jsDelivr specifier (CDN route), only
 * after explicit opt-in, at the first embed request. Disabled by default:
 * zero import attempts. Any failure degrades to a typed unavailable result
 * with no retry (the loader runs at most once per adapter instance).
 */
import { requestUrl } from 'obsidian';
import * as z from 'zod/mini';
import type { Result } from '../model/errors';
import {
	clampBudgetMs,
	errAi,
	okAi,
	raceWithTimeout,
	type AiCapabilities,
	type AiError,
	type AiProviderPort,
	type ChatResult,
	type System1Decision,
	type System1Request,
	type TribunalChatRequest,
} from './port';

/** Pinned disclosed CDN specifier (exact version; quote verbatim in disclosure copy). */
export const IN_PLUGIN_CDN_SPECIFIER =
	'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.web.js';

/**
 * SHA-256 (hex) of the pinned CDN module at {@link IN_PLUGIN_CDN_SPECIFIER},
 * recorded at pin time and quoted in the disclosure copy. The production
 * loader refuses to execute bytes that do not match it: a compromised,
 * yanked-and-republished, or substituted build must never run in the
 * privileged renderer just because the version pin still reads 4.3.2.
 */
export const IN_PLUGIN_CDN_SHA256 =
	'cd7d3236182f456b0b7833015f956df0c71ad63c0ef8bb4d9857d2a787c076e7';

/** Default in-plugin model id (quantized q8 preference at pipeline creation). */
export const DEFAULT_IN_PLUGIN_MODEL_ID = 'Xenova/all-MiniLM-L6-v2';

/** Injected module loader: specifier in, loaded module (unknown shape) out. */
export type InPluginLoader = (specifier: string) => Promise<unknown>;

/** Whether `bytes` digest to `expectedHex` under SHA-256 (hex, case-insensitive). */
export async function verifySha256Hex(bytes: ArrayBuffer, expectedHex: string): Promise<boolean> {
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	const actual = Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
	return actual === expectedHex.trim().toLowerCase();
}

/** Throws when `bytes` do not digest to the pinned CDN SHA-256. */
export async function assertCdnBytesVerified(bytes: ArrayBuffer): Promise<void> {
	if (!(await verifySha256Hex(bytes, IN_PLUGIN_CDN_SHA256))) {
		throw new Error('cdn module integrity check failed');
	}
}

/**
 * Production loader, first use only. The CDN specifier is fetched as bytes
 * and executed only when its SHA-256 matches {@link IN_PLUGIN_CDN_SHA256}
 * (imported from a blob URL, revoked right after evaluation); the
 * user-folder path route imports the user's own file directly - integrity
 * there is the folder owner's, not a remote party's.
 */
export const productionLoader: InPluginLoader = async (specifier) => {
	if (specifier !== IN_PLUGIN_CDN_SPECIFIER) {
		// eslint-disable-next-line no-unsanitized/method -- specifier is the user-configured folder, loaded only after explicit opt-in
		return import(specifier);
	}
	const response = await requestUrl({ url: specifier, method: 'GET', throw: false });
	if (response.status < 200 || response.status >= 300) throw new Error('cdn module fetch failed');
	const bytes = response.arrayBuffer;
	await assertCdnBytesVerified(bytes);
	const url = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
	try {
		// eslint-disable-next-line no-unsanitized/method, @typescript-eslint/no-unsafe-return -- blob built from bytes verified against the pinned SHA-256 above; the loaded module is used only through its typed pipeline seam
		return await import(url);
	} finally {
		URL.revokeObjectURL(url);
	}
};

/** Collaborators for {@link InPluginEmbeddingsAdapter}. */
export interface InPluginEmbeddingsDeps {
	enabled: boolean;
	route: string;
	path: string;
	modelId: string;
	loader?: InPluginLoader;
	/** Whole-embed budget (ms) covering load plus extraction; clamped, absent uses 60000. */
	timeoutMs?: number;
}

const UNAVAILABLE = 'in-plugin unavailable';
const MALFORMED = 'malformed provider response';
const vectorSchema = z.array(z.number());

type Extractor = (text: string, options?: unknown) => Promise<unknown>;
type PipelineFn = (task: string, model: string, options: unknown) => Promise<Extractor>;

/** Reads a flat numeric vector out of an extractor output, or null when wrong-shaped. */
function extractVector(out: unknown): number[] | null {
	const raw: unknown =
		out !== null && typeof out === 'object' && 'data' in out ? out.data : out;
	const arr: unknown[] | null = Array.isArray(raw)
		? raw
		: raw !== null &&
				typeof raw === 'object' &&
				typeof (raw as { length?: unknown }).length === 'number'
			? Array.from(raw as ArrayLike<unknown>)
			: null;
	if (arr === null || arr.length === 0) return null;
	const parsed = vectorSchema.safeParse(arr);
	if (!parsed.success || !parsed.data.every((n) => Number.isFinite(n))) return null;
	return parsed.data;
}

/**
 * In-plugin embeddings port: loads the external transformers runtime on
 * first embed (user path or SHA-256-verified CDN), then embeds locally.
 * Disabled routes attempt zero loads; load failure is memoized typed
 * unavailable, never a retry storm.
 */
export class InPluginEmbeddingsAdapter implements AiProviderPort {
	readonly modelId: string;
	private extractor: Extractor | null = null;
	private loadFailed = false;
	private loading: Promise<Extractor | null> | null = null;

	constructor(private readonly deps: InPluginEmbeddingsDeps) {
		this.modelId = deps.modelId.trim() === '' ? DEFAULT_IN_PLUGIN_MODEL_ID : deps.modelId;
	}

	/** The module specifier for the enabled route, or null when nothing may load. */
	private specifier(): string | null {
		if (!this.deps.enabled) return null;
		if (this.deps.route === 'in-plugin-cdn') return IN_PLUGIN_CDN_SPECIFIER;
		if (this.deps.route === 'in-plugin-path') {
			const path = this.deps.path.trim().replace(/[\\/]+$/, '');
			return path === '' ? null : `${path}/transformers.js`;
		}
		return null;
	}

	/** Loads the pipeline once (failure memoized); never called while disabled. */
	private ensureExtractor(): Promise<Extractor | null> {
		if (this.extractor !== null) return Promise.resolve(this.extractor);
		if (this.loadFailed) return Promise.resolve(null);
		if (this.loading !== null) return this.loading;
		const spec = this.specifier();
		if (spec === null) return Promise.resolve(null);
		const loader = this.deps.loader ?? productionLoader;
		this.loading = (async (): Promise<Extractor | null> => {
			try {
				const mod: unknown = await loader(spec);
				const pipeline = (mod as { pipeline?: unknown } | null)?.pipeline;
				if (typeof pipeline !== 'function') throw new Error('no pipeline');
				const extractor = await (pipeline as PipelineFn)('feature-extraction', this.modelId, {
					dtype: 'q8',
					quantized: true,
				});
				if (typeof extractor !== 'function') throw new Error('no extractor');
				this.extractor = extractor;
				return extractor;
			} catch {
				this.loadFailed = true;
				return null;
			}
		})();
		return this.loading;
	}

	async capabilities(): Promise<AiCapabilities> {
		if (this.specifier() === null || this.loadFailed) {
			return { embed: false, chat: false, decide: false, models: [], reason: UNAVAILABLE };
		}
		return { embed: true, chat: false, decide: false, models: [this.modelId] };
	}

	async embed(texts: readonly string[]): Promise<Result<readonly Float32Array[], AiError>> {
		if (this.specifier() === null) {
			return errAi({ kind: 'unavailable', reason: UNAVAILABLE });
		}
		if (texts.length === 0) return okAi([]);
		// Load plus extraction race one budget: a hung loader or extractor
		// resolves a typed timeout instead of wedging the caller forever.
		const work = async (): Promise<Result<readonly Float32Array[], AiError>> => {
			const extractor = await this.ensureExtractor();
			if (extractor === null) return errAi({ kind: 'unavailable', reason: UNAVAILABLE });
			const vectors: Float32Array[] = [];
			for (const text of texts) {
				let out: unknown;
				try {
					out = await extractor(text, { pooling: 'mean', normalize: true });
				} catch {
					return errAi({ kind: 'unavailable', reason: UNAVAILABLE });
				}
				const vector = extractVector(out);
				if (vector === null) return errAi({ kind: 'malformed', message: MALFORMED });
				vectors.push(Float32Array.from(vector));
			}
			return okAi(vectors);
		};
		const raced = await raceWithTimeout(work(), clampBudgetMs(this.deps.timeoutMs, 60000));
		return raced.ok ? raced.value : raced;
	}

	async chat(_req: TribunalChatRequest): Promise<Result<ChatResult, AiError>> {
		return errAi({ kind: 'unavailable', reason: UNAVAILABLE });
	}

	async decide(_req: System1Request): Promise<Result<System1Decision | null, AiError>> {
		return okAi(null);
	}
}
