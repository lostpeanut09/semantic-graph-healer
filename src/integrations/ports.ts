/**
 * Shared serializable contract for every optional integration and its circuit
 * breaker. Pure module: it imports no `obsidian` runtime module and no
 * third-party dependency, so the worker bundle and the plugin entry can read
 * these types alike.
 *
 * Every failure is a plain tagged object (D-03): serializable across the
 * worker boundary, `structuredClone`-safe, never an Error subclass carrying a
 * stack or any secret value. `Result` is the project envelope from
 * `src/model/errors.ts` so the integration layer shares one shape with every
 * other public surface.
 */
import type { Result } from '../model/errors';

/** The optional ecosystem plugins an adapter can wrap. */
export type IntegrationName = 'datacore' | 'smart-connections' | 'breadcrumbs';

/** One tagged integration failure; every adapter and the breaker speaks this union. */
export type IntegrationError =
	| { readonly kind: 'circuit_open'; readonly adapter: IntegrationName; readonly retryAt: number }
	| { readonly kind: 'unavailable'; readonly adapter: IntegrationName; readonly detail?: string }
	| { readonly kind: 'timeout'; readonly adapter: IntegrationName; readonly timeoutMs: number }
	| {
			readonly kind: 'parse';
			readonly adapter: IntegrationName;
			readonly path: string;
			readonly issues: string[];
	  }
	| {
			readonly kind: 'unsupported_layout';
			readonly adapter: IntegrationName;
			readonly reason: string;
	  }
	| { readonly kind: 'query_failed'; readonly adapter: IntegrationName; readonly message: string };

/** The project's Result envelope over the integration error union. */
export type IntegrationResult<T> = Result<T, IntegrationError>;

/** One optional integration adapter's identity and read-only readiness probe. */
export interface IntegrationPort {
	readonly name: IntegrationName;
	isAvailable(): boolean;
}

/**
 * Read-only view over hidden vault paths (for example `.smart-env/`): the
 * DataAdapter subset an adapter may touch. Hidden folders are invisible to the
 * Vault API, so adapters receive this reader instead of an `App`; the
 * interface deliberately carries no write/mkdir/remove method.
 */
export interface HiddenVaultReader {
	exists(path: string): Promise<boolean>;
	stat(path: string): Promise<{ readonly size: number } | null>;
	list(
		path: string,
	): Promise<{ readonly files: readonly string[]; readonly folders: readonly string[] }>;
	read(path: string): Promise<string>;
}

/**
 * One Breadcrumbs edge snapped synchronously off the WASM edge struct before
 * any await: holding a live `EdgeStruct` across a graph rebuild throws
 * "Revision mismatch", so only this plain record may leave the snapshot.
 */
export interface BreadcrumbsSnapshotEdge {
	readonly edgeType: string;
	readonly sourcePath: string;
	readonly targetPath: string;
	readonly explicit: boolean;
	readonly round: number;
}
