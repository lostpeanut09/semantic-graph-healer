import { readFileSync } from 'node:fs';

/**
 * Test transport harness: replays recorded provider payloads through the same
 * injected-transport contract production adapters consume, and records every
 * request so tests can assert exact bodies (e.g. Ollama `stream: false`).
 * No global fetch stubbing — isolation holds by construction because adapters
 * only ever receive this injected transport.
 */

/** Request shape every adapter sends through its injected transport. */
export interface AiTransportRequest {
	url: string;
	method: string;
	headers?: Record<string, string>;
	body?: string;
}

/** Response shape returned by the transport (production wraps `requestUrl` with `throw: false`). */
export interface AiTransportResponse {
	status: number;
	json: unknown;
}

/** Transport contract pinned for every later adapter: never `fetch`. */
export type AiTransport = (req: AiTransportRequest) => Promise<AiTransportResponse>;

/** One recorded request, with its body parsed when it is JSON text. */
export interface RecordedRequest {
	url: string;
	method: string;
	headers?: Record<string, string>;
	body?: string;
	parsedBody: unknown;
}

/** Handle for a deferred route: the transport promise stays pending until `release`. */
export interface DeferredRouteHandle {
	promise: Promise<AiTransportResponse>;
	release: (json?: unknown, status?: number) => void;
	reject: (error?: unknown) => void;
}

type RouteHandler = () => Promise<AiTransportResponse> | AiTransportResponse;

interface Route {
	urlSubstring: string;
	handler: RouteHandler;
}

/**
 * Loads a recorded JSON fixture from `tests/fixtures/ai/` by file name
 * (e.g. `loadAiFixture('ollamaChat.json')`). Throws via the filesystem when
 * the name is unknown — a typo must fail loudly, never replay `undefined`.
 */
export function loadAiFixture(name: string): unknown {
	const raw = readFileSync(`tests/fixtures/ai/${name}`, 'utf8');
	return JSON.parse(raw) as unknown;
}

function parseBody(body: string | undefined): unknown {
	if (body === undefined) return undefined;
	try {
		return JSON.parse(body) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * Replay transport for tests. Register routes by URL substring, inject
 * `transport` wherever production uses the `requestUrl` wrapper, then assert
 * against `requests`.
 */
export class FakeTransport {
	readonly requests: RecordedRequest[] = [];
	readonly #routes: Route[] = [];

	/** Registers a recorded response for URLs containing `urlSubstring`. */
	route(urlSubstring: string, json: unknown, status = 200): this {
		this.#routes.push({
			urlSubstring,
			handler: () => ({ status, json }),
		});
		return this;
	}

	/** Alias for {@link route}. */
	when(urlSubstring: string, json: unknown, status = 200): this {
		return this.route(urlSubstring, json, status);
	}

	/** Registers a recorded fixture payload for URLs containing `urlSubstring`. */
	routeFixture(urlSubstring: string, fixtureName: string, status = 200): this {
		return this.route(urlSubstring, loadAiFixture(fixtureName), status);
	}

	/**
	 * Registers a route whose response stays pending until the returned handle
	 * is released — the never-resolving-provider shape timeout tests drive.
	 */
	deferRoute(urlSubstring: string): DeferredRouteHandle {
		let release!: (json?: unknown, status?: number) => void;
		let reject!: (error?: unknown) => void;
		const promise = new Promise<AiTransportResponse>((resolve, rejectPromise) => {
			release = (json?: unknown, status = 200) => {
				resolve({ status, json });
			};
			reject = rejectPromise;
		});
		this.#routes.push({ urlSubstring, handler: () => promise });
		return { promise, release, reject };
	}

	/** The injectable transport itself; satisfies {@link AiTransport}. */
	transport: AiTransport = async (req: AiTransportRequest): Promise<AiTransportResponse> => {
		this.requests.push({
			url: req.url,
			method: req.method,
			headers: req.headers,
			body: req.body,
			parsedBody: parseBody(req.body),
		});
		const matched = this.#routes.find((r) => req.url.includes(r.urlSubstring));
		if (!matched) {
			throw new Error(`FakeTransport: no route matched URL ${req.url}`);
		}
		return matched.handler();
	};
}

/** Minimal vault reader surface the read-spy factory wraps. */
export interface VaultReaderLike {
	read: (path: string) => Promise<string>;
	cachedRead: (path: string) => Promise<string>;
}

/** Vault reader that counts `read`/`cachedRead` calls per path. */
export interface VaultReadSpy extends VaultReaderLike {
	counts: ReadonlyMap<string, number>;
	countFor: (path: string) => number;
	totalReads: () => number;
	readPaths: () => string[];
}

/**
 * Spy factory for content-aware tests: wraps an optional reader (defaults to
 * empty strings) and counts every `cachedRead`/`read` call per path, so a
 * test can prove only explicitly requested notes were ever read.
 */
export function createVaultReadSpy(reader: Partial<VaultReaderLike> = {}): VaultReadSpy {
	const counts = new Map<string, number>();
	const bump = (path: string): void => {
		counts.set(path, (counts.get(path) ?? 0) + 1);
	};
	const readImpl = reader.read ?? (async (): Promise<string> => '');
	const cachedReadImpl = reader.cachedRead ?? (async (): Promise<string> => '');
	return {
		counts,
		countFor: (path: string): number => counts.get(path) ?? 0,
		totalReads: (): number => [...counts.values()].reduce((sum, n) => sum + n, 0),
		readPaths: (): string[] => [...counts.keys()],
		read: async (path: string): Promise<string> => {
			bump(path);
			return readImpl(path);
		},
		cachedRead: async (path: string): Promise<string> => {
			bump(path);
			return cachedReadImpl(path);
		},
	};
}
