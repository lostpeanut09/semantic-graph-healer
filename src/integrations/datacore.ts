/**
 * Read-only Datacore enrichment adapter (INT-01).
 *
 * RED stub: the exports exist with their final signatures so the adapter and
 * absence suites fail on their assertions (not on a load error); the bounded,
 * breaker-wrapped, zod-validated implementation lands in the GREEN commit.
 */
import * as z from 'zod/mini';
import { err } from '../model/errors';
import type { CircuitBreaker } from './breaker';
import type { IntegrationError, IntegrationPort, IntegrationResult } from './ports';

/** Hard caps on every value the adapter copies out of Datacore. */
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

export type DatacorePageProjection = z.infer<typeof datacorePageProjectionSchema>;

/** The Datacore enrichment port: identity, readiness probe and two read-only calls. */
export interface DatacoreAdapter extends IntegrationPort {
	readonly name: 'datacore';
	readPage(path: string): Promise<IntegrationResult<DatacorePageProjection>>;
	tryQuery(query: string, limit?: number): Promise<IntegrationResult<readonly unknown[]>>;
}

export interface DatacoreAdapterDeps {
	readonly plugin: unknown;
	readonly breaker: CircuitBreaker;
	/** Clock seam reserved for callers that also construct the breaker. */
	readonly now?: () => number;
}

export function createDatacoreAdapter(deps: DatacoreAdapterDeps): DatacoreAdapter {
	void deps;
	const stubError: IntegrationError = {
		kind: 'unavailable',
		adapter: 'datacore',
		detail: 'RED stub',
	};
	return {
		name: 'datacore',
		isAvailable: () => false,
		readPage: () => Promise.resolve(err(stubError)),
		tryQuery: () => Promise.resolve(err(stubError)),
	};
}
