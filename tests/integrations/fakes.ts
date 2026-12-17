/**
 * Wave 0 fake integration ports and structural third-party plugin surfaces.
 *
 * No real ecosystem plugin is ever installed in tests: every fake below is a
 * plain structural object (or recording class) speaking the same injected
 * contracts production adapters consume. The four hostile failure modes -
 * absent, throws, times-out and garbage - exist for every adapter name so
 * each absence-path test injects the same vocabulary.
 */
import { compareCodeUnits } from '../../src/core/detection/id';
import type {
	BreadcrumbsSnapshotEdge,
	HiddenVaultReader,
	IntegrationError,
	IntegrationName,
	IntegrationPort,
} from '../../src/integrations/ports';

/** Every adapter name under the shared integration contract. */
export const INTEGRATION_NAMES: readonly IntegrationName[] = Object.freeze([
	'datacore',
	'smart-connections',
	'breadcrumbs',
] as const);

/** The four hostile failure modes the absence-path tests inject. */
export type FailureMode = 'absent' | 'throws' | 'times-out' | 'garbage';

/** Every failure mode in a stable iteration order. */
export const FAILURE_MODES: readonly FailureMode[] = Object.freeze([
	'absent',
	'throws',
	'times-out',
	'garbage',
] as const);

/** Deferred route handle shape copied from tests/ai/fakeTransport.ts. */
export interface DeferredCall<T = unknown> {
	readonly promise: Promise<T>;
	release(value?: T): void;
	reject(error?: unknown): void;
}

/** Builds a promise that stays pending until the handle is released or rejected. */
export function createDeferred<T = unknown>(): DeferredCall<T> {
	let resolvePromise!: (value: T) => void;
	let rejectPromise!: (error?: unknown) => void;
	const promise = new Promise<T>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	return {
		promise,
		release: (value?: T) => {
			resolvePromise(value as T);
		},
		reject: rejectPromise,
	};
}

/** Wrong-shaped payloads every adapter must reject with a typed parse error. */
export interface GarbagePayload {
	/** Null and a non-object array (no record shape at all). */
	readonly nullValue: null;
	readonly booleanValue: boolean;
	readonly nonObjectArray: readonly unknown[];
	/** NaN and +/-Infinity scores, never a finite clamped value. */
	readonly nanScores: readonly { readonly path: string; readonly score: unknown }[];
	/** Non-finite vectors and an oversized finite vector. */
	readonly nanVector: readonly number[];
	readonly oversizedVector: readonly number[];
	/** Oversized rows plus rows whose fields are the wrong type. */
	readonly oversizedRows: readonly { readonly path: string; readonly score: number }[];
	readonly badRows: readonly unknown[];
}

/** Creates a fresh garbage payload (fresh arrays, never shared mutable state). */
export function createGarbagePayload(): GarbagePayload {
	return {
		nullValue: null,
		booleanValue: true,
		nonObjectArray: [null, undefined, 7, 'text', [], true],
		nanScores: [
			{ path: 'notes/alpha.md', score: Number.NaN },
			{ path: 'notes/beta.md', score: Number.POSITIVE_INFINITY },
			{ path: 'notes/gamma.md', score: Number.NEGATIVE_INFINITY },
			{ path: 'notes/delta.md', score: '0.9' },
		],
		nanVector: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
		oversizedVector: Array.from({ length: 10_000 }, (_, index) => index / 10_000),
		oversizedRows: Array.from({ length: 1_000 }, (_, index) => ({
			path: `notes/row-${index}.md`,
			score: 0.5,
		})),
		badRows: [null, 7, 'text', [], { path: 7, score: {} }],
	};
}

/**
 * One recording fake integration port. `isAvailable()` counts probes; `call()`
 * drives the raw hostile surface for the configured mode:
 *
 * - absent: probe false; a call resolves a typed `unavailable` value
 * - throws: `call()` throws synchronously; `callAsync()` returns a rejected promise
 * - times-out: `call()` returns the deferred never-resolving promise
 * - garbage: `call()` returns a fresh wrong-shaped payload
 */
export class RecordingIntegrationPort implements IntegrationPort {
	readonly name: IntegrationName;
	readonly mode: FailureMode;
	readonly deferred?: DeferredCall<unknown>;
	#probes = 0;
	#calls = 0;

	constructor(name: IntegrationName, mode: FailureMode) {
		this.name = name;
		this.mode = mode;
		if (mode === 'times-out') this.deferred = createDeferred();
	}

	/** How many times the readiness probe was read. */
	get probeCount(): number {
		return this.#probes;
	}

	/** How many times the hostile call surface was invoked. */
	get callCount(): number {
		return this.#calls;
	}

	isAvailable(): boolean {
		this.#probes += 1;
		return this.mode !== 'absent';
	}

	/** Invokes the hostile surface once; behavior follows {@link mode}. */
	call(): unknown {
		this.#calls += 1;
		switch (this.mode) {
			case 'absent': {
				const unavailable: IntegrationError = {
					kind: 'unavailable',
					adapter: this.name,
					detail: 'a plugin is absent',
				};
				return unavailable;
			}
			case 'throws':
				throw new Error(`${this.name} fake surface threw synchronously`);
			case 'times-out':
				return this.deferred?.promise;
			case 'garbage':
				return createGarbagePayload();
		}
	}

	/** Promise-shaped call: rejected promise for `throws`, otherwise `call()` wrapped. */
	callAsync(): Promise<unknown> {
		if (this.mode === 'throws') {
			this.#calls += 1;
			return Promise.reject(new Error(`${this.name} fake surface rejected`));
		}
		try {
			return Promise.resolve(this.call());
		} catch (cause) {
			return Promise.reject(cause instanceof Error ? cause : new Error(String(cause)));
		}
	}
}

/** Creates one recording fake port for `name` in `mode`. */
export function createFakePort(name: IntegrationName, mode: FailureMode): RecordingIntegrationPort {
	return new RecordingIntegrationPort(name, mode);
}

/** Creates all four failure-mode variants for one adapter name. */
export function createAllFailureFakes(
	name: IntegrationName,
): Readonly<Record<FailureMode, RecordingIntegrationPort>> {
	return {
		absent: createFakePort(name, 'absent'),
		throws: createFakePort(name, 'throws'),
		'times-out': createFakePort(name, 'times-out'),
		garbage: createFakePort(name, 'garbage'),
	};
}

// ---------------------------------------------------------------------------
// Datacore structural fake (version 0.1.29 shape)
// ---------------------------------------------------------------------------

/** Datacore version pinned by the project's capability probe. */
export const DATACORE_TESTED_VERSION = '0.1.29';

/** Any value the Datacore page surface returns; defaults to a MarkdownPage-like record. */
export type DatacorePageResponse = () => unknown;

export interface DatacoreFakeOptions {
	readonly version?: string;
	readonly page?: (path: string) => unknown;
	readonly tryQuery?: (query: string, args: readonly unknown[]) => unknown;
	readonly query?: (query: string, args: readonly unknown[]) => unknown;
}

/** A default MarkdownPage-shaped record the Datacore projection can read. */
export function defaultDatacorePage(path: string): Record<string, unknown> {
	const name = path.split('/').pop()?.replace(/\.md$/i, '') ?? path;
	return {
		$path: path,
		$name: name,
		$frontmatter: {},
		$infields: {},
		$tags: ['#fake'],
		$links: [],
		$sections: [{ label: 'body' }],
	};
}

/**
 * Structural fake for the Datacore plugin surface: `{ manifest, api: { tryQuery,
 * query, page } }`. Calls are recorded; `tryQuery`/`query` return their
 * Datacore `{ successful, value|error }` result shape (Promises, as in the real
 * API) while `page(path)` returns synchronously.
 */
export class FakeDatacorePlugin {
	readonly manifest: {
		readonly id: 'datacore';
		readonly name: string;
		readonly version: string;
	};
	readonly api: {
		readonly tryQuery: (query: string, ...args: unknown[]) => Promise<unknown>;
		readonly query: (query: string, ...args: unknown[]) => Promise<unknown>;
		readonly page: (path: string) => unknown;
	};
	readonly tryQueryCalls: Array<{ readonly query: string; readonly args: readonly unknown[] }> = [];
	readonly queryCalls: Array<{ readonly query: string; readonly args: readonly unknown[] }> = [];
	readonly pageCalls: string[] = [];

	constructor(options: DatacoreFakeOptions = {}) {
		this.manifest = {
			id: 'datacore',
			name: 'Datacore',
			version: options.version ?? DATACORE_TESTED_VERSION,
		};
		const page = options.page ?? ((path: string) => defaultDatacorePage(path));
		const tryQuery = options.tryQuery ?? (() => ({ successful: true, value: [] }));
		const query = options.query ?? (() => ({ successful: true, value: [] }));
		this.api = {
			page: (path: string) => {
				this.pageCalls.push(path);
				return page(path);
			},
			tryQuery: (queryText: string, ...args: unknown[]) => {
				this.tryQueryCalls.push({ query: queryText, args });
				return Promise.resolve(tryQuery(queryText, args));
			},
			query: (queryText: string, ...args: unknown[]) => {
				this.queryCalls.push({ query: queryText, args });
				return Promise.resolve(query(queryText, args));
			},
		};
	}
}

/** Creates one Datacore structural fake (defaults to the tested 0.1.29 shape). */
export function createDatacoreFake(options: DatacoreFakeOptions = {}): FakeDatacorePlugin {
	return new FakeDatacorePlugin(options);
}

// ---------------------------------------------------------------------------
// Breadcrumbs structural fake (4.x BCAPI + WASM edge structs + revision trap)
// ---------------------------------------------------------------------------

/** Breadcrumbs version pinned by the project's capability probe. */
export const BREADCRUMBS_TESTED_VERSION = '4.23.0';

/** Exact message a live WASM EdgeStruct throws after the graph rebuilds. */
export const BREADCRUMBS_REVISION_MISMATCH = 'Revision mismatch';

export interface BreadcrumbsEdgeSeed {
	readonly edgeType: string;
	readonly sourcePath: string;
	readonly targetPath: string;
	readonly explicit?: boolean;
	readonly round?: number;
}

export interface BreadcrumbsFakeField {
	readonly label: string;
	readonly hide_in_views?: boolean;
}

export interface BreadcrumbsFakeFieldGroup {
	readonly label: string;
	readonly fields: readonly string[];
}

export interface BreadcrumbsFakeManifest {
	readonly id: 'breadcrumbs';
	readonly name: string;
	readonly version: string;
	readonly minAppVersion: string;
}

/**
 * One graph-revision-captured edge struct. Accessors assert the captured
 * revision is still current, throwing the exact WASM "Revision mismatch"
 * message once the graph has been rebuilt (`bumpRevision()`).
 */
export class FakeEdgeStruct {
	private readonly seed: BreadcrumbsEdgeSeed;
	private readonly capturedRevision: number;

	constructor(
		private readonly graph: FakeBreadcrumbsGraph,
		capturedRevision: number,
		seed: BreadcrumbsEdgeSeed,
	) {
		this.capturedRevision = capturedRevision;
		this.seed = seed;
	}

	private live(): void {
		this.graph.assertRevision(this.capturedRevision);
	}

	get edge_type(): string {
		this.live();
		return this.seed.edgeType;
	}

	source_path(graph: unknown): string {
		void graph;
		this.live();
		return this.seed.sourcePath;
	}

	target_path(graph: unknown): string {
		void graph;
		this.live();
		return this.seed.targetPath;
	}

	edge_source(graph: unknown): string {
		return this.source_path(graph);
	}

	explicit(graph: unknown): boolean {
		void graph;
		this.live();
		return this.seed.explicit ?? true;
	}

	round(graph: unknown): number {
		void graph;
		this.live();
		return this.seed.round ?? 0;
	}

	source_resolved(graph: unknown): boolean {
		void graph;
		this.live();
		return true;
	}

	target_resolved(graph: unknown): boolean {
		void graph;
		this.live();
		return true;
	}

	is_self_loop(): boolean {
		this.live();
		return this.seed.sourcePath === this.seed.targetPath;
	}
}

/** EdgeList shape over one revision snapshot: `get_edges()`/`to_array()`/`first()`. */
export class FakeEdgeList {
	private readonly capturedRevision: number;

	constructor(
		private readonly graph: FakeBreadcrumbsGraph,
		capturedRevision: number,
		private readonly seeds: readonly BreadcrumbsEdgeSeed[],
	) {
		this.capturedRevision = capturedRevision;
	}

	get_edges(): FakeEdgeStruct[] {
		this.graph.assertRevision(this.capturedRevision);
		return this.seeds.map(
			(seed) => new FakeEdgeStruct(this.graph, this.capturedRevision, seed),
		);
	}

	to_array(): FakeEdgeStruct[] {
		return this.get_edges();
	}

	first(): FakeEdgeStruct | undefined {
		return this.get_edges()[0];
	}

	group_by_type(): Map<string, FakeEdgeStruct[]> {
		const groups = new Map<string, FakeEdgeStruct[]>();
		for (const edge of this.get_edges()) {
			const group = groups.get(edge.edge_type) ?? [];
			group.push(edge);
			groups.set(edge.edge_type, group);
		}
		return groups;
	}
}

/** Structural NoteGraph fake with a monotonic revision counter and edge seeds. */
export class FakeBreadcrumbsGraph {
	#revision = 0;
	private readonly outgoing = new Map<string, BreadcrumbsEdgeSeed[]>();
	private readonly incoming = new Map<string, BreadcrumbsEdgeSeed[]>();
	private readonly nodes = new Set<string>();

	seedEdges(seeds: readonly BreadcrumbsEdgeSeed[]): void {
		for (const seed of seeds) this.addEdge(seed);
	}

	addEdge(seed: BreadcrumbsEdgeSeed): void {
		this.nodes.add(seed.sourcePath);
		this.nodes.add(seed.targetPath);
		const out = this.outgoing.get(seed.sourcePath) ?? [];
		out.push(seed);
		this.outgoing.set(seed.sourcePath, out);
		const inc = this.incoming.get(seed.targetPath) ?? [];
		inc.push(seed);
		this.incoming.set(seed.targetPath, inc);
	}

	get revision(): number {
		return this.#revision;
	}

	/** Rebuilds the graph: every previously captured edge/list becomes stale. */
	bumpRevision(): void {
		this.#revision += 1;
	}

	/** Throws the live WASM revision error when `capturedRevision` is stale. */
	assertRevision(capturedRevision: number): void {
		if (capturedRevision !== this.#revision) {
			throw new Error(BREADCRUMBS_REVISION_MISMATCH);
		}
	}

	get_outgoing_edges(node: string): FakeEdgeList | undefined {
		const seeds = this.outgoing.get(node);
		if (seeds === undefined) return undefined;
		return new FakeEdgeList(this, this.#revision, seeds);
	}

	get_incoming_edges(node: string): FakeEdgeList | undefined {
		const seeds = this.incoming.get(node);
		if (seeds === undefined) return undefined;
		return new FakeEdgeList(this, this.#revision, seeds);
	}

	has_node(node: string): boolean {
		return this.nodes.has(node);
	}
}

export interface BreadcrumbsFakeOptions {
	readonly version?: string;
	readonly edges?: readonly BreadcrumbsEdgeSeed[];
	readonly fields?: readonly BreadcrumbsFakeField[];
	readonly fieldGroups?: readonly BreadcrumbsFakeFieldGroup[];
}

const DEFAULT_BREADCRUMBS_FIELDS: readonly BreadcrumbsFakeField[] = [
	{ label: 'up' },
	{ label: 'down' },
	{ label: 'next' },
	{ label: 'prev' },
	{ label: 'same' },
];

const DEFAULT_BREADCRUMBS_GROUPS: readonly BreadcrumbsFakeFieldGroup[] = [
	{ label: 'Directions', fields: ['up', 'down'] },
	{ label: 'Sequence', fields: ['next', 'prev'] },
];

/**
 * Structural fake for the Breadcrumbs `BCAPI`: `get_neighbours(node)` returns
 * the graph's outgoing EdgeList (or undefined), `fields`/`field_groups` carry
 * the 4.x label groups (defaults are the canonical `up/down/next/prev/same`).
 */
export class FakeBCAPI {
	readonly manifest: BreadcrumbsFakeManifest;
	readonly graph: FakeBreadcrumbsGraph;
	readonly calls: Array<string | undefined> = [];
	readonly fields: readonly BreadcrumbsFakeField[];
	readonly field_groups: readonly BreadcrumbsFakeFieldGroup[];

	constructor(options: BreadcrumbsFakeOptions = {}) {
		this.manifest = {
			id: 'breadcrumbs',
			name: 'Breadcrumbs',
			version: options.version ?? BREADCRUMBS_TESTED_VERSION,
			minAppVersion: '1.14.0',
		};
		this.graph = new FakeBreadcrumbsGraph();
		this.graph.seedEdges(options.edges ?? []);
		this.fields = options.fields ?? DEFAULT_BREADCRUMBS_FIELDS;
		this.field_groups = options.fieldGroups ?? DEFAULT_BREADCRUMBS_GROUPS;
	}

	/** The plugin-shaped wrapper whose `api` is this instance (BCAPI.plugin). */
	get plugin(): {
		readonly manifest: BreadcrumbsFakeManifest;
		readonly api: FakeBCAPI;
		readonly graph: FakeBreadcrumbsGraph;
	} {
		return { manifest: this.manifest, api: this, graph: this.graph };
	}

	get_neighbours(node?: string): FakeEdgeList | undefined {
		this.calls.push(node);
		if (node === undefined) return undefined;
		return this.graph.get_outgoing_edges(node);
	}

	refresh(): Promise<void> {
		return Promise.resolve();
	}

	create_list_index(): unknown {
		return undefined;
	}
}

export interface BreadcrumbsFake {
	readonly manifest: BreadcrumbsFakeManifest;
	readonly plugin: {
		readonly manifest: BreadcrumbsFakeManifest;
		readonly api: FakeBCAPI;
		readonly graph: FakeBreadcrumbsGraph;
	};
	readonly api: FakeBCAPI;
	/** `window.BCAPI` alias for the same instance. */
	readonly BCAPI: FakeBCAPI;
	readonly graph: FakeBreadcrumbsGraph;
}

/** Creates one Breadcrumbs structural fake (BCAPI + graph + snapshot edge seeds). */
export function createBreadcrumbsFake(options: BreadcrumbsFakeOptions = {}): BreadcrumbsFake {
	const api = new FakeBCAPI(options);
	return {
		manifest: api.manifest,
		plugin: api.plugin,
		api,
		BCAPI: api,
		graph: api.graph,
	};
}

/** Convenience: converts seeds into the plain snapshot shape adapters emit. */
export function seedToSnapshot(seed: BreadcrumbsEdgeSeed): BreadcrumbsSnapshotEdge {
	return {
		edgeType: seed.edgeType,
		sourcePath: seed.sourcePath,
		targetPath: seed.targetPath,
		explicit: seed.explicit ?? true,
		round: seed.round ?? 0,
	};
}

// ---------------------------------------------------------------------------
// Smart Connections env-surface structural fake (4.7.2 shape)
// ---------------------------------------------------------------------------

export interface SmartConnectionsFakeOptions {
	readonly loaded?: boolean;
	readonly items?: Readonly<Record<string, readonly number[]>>;
	readonly findConnections?: (path: string, args: readonly unknown[]) => unknown;
	readonly search?: (path: string, args: readonly unknown[]) => unknown;
	readonly find?: (query: unknown) => unknown;
	readonly topK?: (request: unknown) => unknown;
	readonly embeddingsTopK?: (request: unknown) => unknown;
}

export interface SmartConnectionsFakeCall {
	readonly method: 'find_connections' | 'search' | 'find' | 'top_k' | 'embeddings.top_k';
	readonly args: readonly unknown[];
}

export interface SmartConnectionsFakeEnv {
	readonly loaded: boolean;
	readonly calls: SmartConnectionsFakeCall[];
	readonly smart_sources: {
		readonly items: Record<string, { readonly vec: readonly number[] }>;
		find_connections(path: string, ...args: unknown[]): Promise<unknown>;
		search(path: string, ...args: unknown[]): Promise<unknown>;
		find(query: unknown): Promise<unknown>;
		top_k(request: unknown): Promise<unknown>;
		readonly embeddings: {
			top_k(request: unknown): Promise<unknown>;
		};
	};
}

/**
 * Structural fake for the Smart Connections environment surface:
 * `env.smart_sources` with the five callable similarity shapes
 * (`find_connections`, `search`, `find`, `top_k`, `embeddings.top_k`) and an
 * `items` map carrying `.vec` vectors. Every call is recorded.
 */
export function createSmartConnectionsFakeEnv(
	options: SmartConnectionsFakeOptions = {},
): SmartConnectionsFakeEnv {
	const calls: SmartConnectionsFakeCall[] = [];
	const items: Record<string, { readonly vec: readonly number[] }> = {};
	for (const [path, vec] of Object.entries(options.items ?? {})) {
		items[path] = { vec: [...vec] };
	}
	const record = (method: SmartConnectionsFakeCall['method'], args: readonly unknown[]): void => {
		calls.push({ method, args });
	};
	return {
		loaded: options.loaded ?? true,
		calls,
		smart_sources: {
			items,
			find_connections: (path: string, ...args: unknown[]) => {
				record('find_connections', [path, ...args]);
				return Promise.resolve(options.findConnections?.(path, args) ?? []);
			},
			search: (path: string, ...args: unknown[]) => {
				record('search', [path, ...args]);
				return Promise.resolve(options.search?.(path, args) ?? []);
			},
			find: (query: unknown) => {
				record('find', [query]);
				return Promise.resolve(options.find?.(query) ?? []);
			},
			top_k: (request: unknown) => {
				record('top_k', [request]);
				return Promise.resolve(options.topK?.(request) ?? []);
			},
			embeddings: {
				top_k: (request: unknown) => {
					record('embeddings.top_k', [request]);
					return Promise.resolve(options.embeddingsTopK?.(request) ?? []);
				},
			},
		},
	};
}

export interface SmartConnectionsFakePlugin {
	readonly manifest: {
		readonly id: 'smart-connections';
		readonly name: string;
		readonly version: string;
	};
	readonly api: Record<string, unknown>;
	readonly env: SmartConnectionsFakeEnv;
}

/** Creates a Smart Connections plugin-shaped fake (`{ manifest, api, env }`). */
export function createSmartConnectionsFakePlugin(
	options: SmartConnectionsFakeOptions = {},
): SmartConnectionsFakePlugin {
	return {
		manifest: { id: 'smart-connections', name: 'Smart Connections', version: '4.7.2' },
		api: {},
		env: createSmartConnectionsFakeEnv(options),
	};
}

// ---------------------------------------------------------------------------
// HiddenVaultReader fake (read-only, recording)
// ---------------------------------------------------------------------------

export type HiddenVaultReadMethod = 'exists' | 'stat' | 'list' | 'read';

export interface HiddenVaultCall {
	readonly method: HiddenVaultReadMethod;
	readonly path: string;
}

export interface HiddenVaultFileFixture {
	readonly content: string;
	/** Optional explicit stat size; defaults to the content length. */
	readonly size?: number;
}

export type HiddenVaultFixtureValue = string | HiddenVaultFileFixture;

export interface HiddenVaultReaderFakeOptions {
	readonly files?: Readonly<Record<string, HiddenVaultFixtureValue>>;
	readonly folders?: readonly string[];
}

function normalizeHiddenPath(path: string): string {
	return path.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Recording fake of the read-only {@link HiddenVaultReader}: a fixture map of
 * hidden files with optional per-file stat sizes, a derived folder set and a
 * full call log. Deliberately no write/mkdir/remove property exists on it.
 */
export class FakeHiddenVaultReader implements HiddenVaultReader {
	readonly calls: HiddenVaultCall[] = [];
	private readonly files = new Map<string, HiddenVaultFileFixture>();
	private readonly folders = new Set<string>();

	constructor(options: HiddenVaultReaderFakeOptions = {}) {
		for (const [rawPath, value] of Object.entries(options.files ?? {})) {
			const path = normalizeHiddenPath(rawPath);
			this.files.set(path, typeof value === 'string' ? { content: value } : value);
			const parts = path.split('/');
			for (let index = 1; index < parts.length; index += 1) {
				this.folders.add(parts.slice(0, index).join('/'));
			}
		}
		for (const rawFolder of options.folders ?? []) {
			this.folders.add(normalizeHiddenPath(rawFolder));
		}
	}

	exists(rawPath: string): Promise<boolean> {
		const path = normalizeHiddenPath(rawPath);
		this.calls.push({ method: 'exists', path });
		return Promise.resolve(this.files.has(path) || this.folders.has(path));
	}

	stat(rawPath: string): Promise<{ readonly size: number } | null> {
		const path = normalizeHiddenPath(rawPath);
		this.calls.push({ method: 'stat', path });
		const file = this.files.get(path);
		if (file === undefined) return Promise.resolve(null);
		return Promise.resolve({ size: file.size ?? file.content.length });
	}

	list(rawPath: string): Promise<{ readonly files: readonly string[]; readonly folders: readonly string[] }> {
		const path = normalizeHiddenPath(rawPath);
		this.calls.push({ method: 'list', path });
		const prefix = path === '' ? '' : `${path}/`;
		const files: string[] = [];
		const folders = new Set<string>();
		for (const filePath of this.files.keys()) {
			if (!filePath.startsWith(prefix)) continue;
			const rest = filePath.slice(prefix.length);
			if (rest.includes('/')) continue;
			files.push(filePath);
		}
		for (const folderPath of this.folders) {
			if (!folderPath.startsWith(prefix)) continue;
			const rest = folderPath.slice(prefix.length);
			if (rest === '' || rest.includes('/')) continue;
			folders.add(folderPath);
		}
		files.sort(compareCodeUnits);
		return Promise.resolve({
			files,
			folders: [...folders].sort(compareCodeUnits),
		});
	}

	read(rawPath: string): Promise<string> {
		const path = normalizeHiddenPath(rawPath);
		this.calls.push({ method: 'read', path });
		const file = this.files.get(path);
		if (file === undefined) {
			return Promise.reject(new Error(`fake hidden reader: no such file ${path}`));
		}
		return Promise.resolve(file.content);
	}
}

/** Creates one recording fake hidden-vault reader over the supplied fixture map. */
export function createHiddenVaultReaderFake(
	options: HiddenVaultReaderFakeOptions = {},
): FakeHiddenVaultReader {
	return new FakeHiddenVaultReader(options);
}
