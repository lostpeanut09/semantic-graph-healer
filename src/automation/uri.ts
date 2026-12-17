/**
 * `obsidian://sgh` URI protocol boundary: strict per-op zod/mini parsing and a
 * bounded, never-rejecting handler over the public automation facade.
 *
 * Every parameter is hostile string input. Unknown ops, unknown/extra keys
 * (including token/planId/confirm) and malformed values emit one typed Notice
 * with zero facade calls. Read ops only exist in this slice.
 */
import * as z from 'zod/mini';
import { toGraphError } from '../model/errors';
import type { HealerAutomationApi } from './api';

/** The registered `obsidian://sgh` handler: accepts protocol params, never rejects. */
export type SghUriHandler = (params: Record<string, unknown>) => Promise<void>;

/** Dependencies for {@link createSghUriHandler}. */
export interface UriHandlerDeps {
	readonly automation: HealerAutomationApi;
	readonly notify: (message: string) => void;
}

const PARSE_NOTICE = 'Semantic Graph Healer: automation failed (parse)';

const envelopeSchema = z.object({
	action: z.literal('sgh'),
	op: z.enum(['analyze', 'suggestions', 'metrics']),
});

const metricsSchema = z.strictObject({
	action: z.literal('sgh'),
	op: z.literal('metrics'),
	vault: z.optional(z.string().check(z.maxLength(256))),
	output: z.optional(z.string().check(z.maxLength(1024))),
});

function failureNotice(error: { readonly kind: string; readonly message?: string }): string {
	const detail = error.kind === 'vault' && error.message !== undefined ? `: ${error.message}` : '';
	return `Semantic Graph Healer: automation failed (${error.kind})${detail}`;
}

function metricsSummary(value: {
	readonly detection: {
		readonly graph: { readonly nodes: number; readonly edges: number };
	} | null;
	readonly analysis: {
		readonly summary: { readonly notes: number; readonly edges: number };
	} | null;
}): string {
	const detection =
		value.detection === null
			? 'not_run'
			: `${value.detection.graph.nodes} notes, ${value.detection.graph.edges} edges`;
	const analysis =
		value.analysis === null
			? 'not_run'
			: `${value.analysis.summary.notes} notes, ${value.analysis.summary.edges} edges`;
	return `Metrics: detection ${detection}; analysis ${analysis}`;
}

async function route(deps: UriHandlerDeps, raw: Record<string, unknown>): Promise<void> {
	const envelope = envelopeSchema.safeParse(raw);
	if (!envelope.success) {
		deps.notify(PARSE_NOTICE);
		return;
	}
	if (envelope.data.op !== 'metrics') {
		// analyze/suggestions and the hidden-root output writer land with the
		// next tasks; until then they are rejected like any unknown op.
		deps.notify(PARSE_NOTICE);
		return;
	}
	const parsed = metricsSchema.safeParse(raw);
	if (!parsed.success) {
		deps.notify(PARSE_NOTICE);
		return;
	}
	if (parsed.data.output !== undefined) {
		deps.notify(PARSE_NOTICE);
		return;
	}
	let result: ReturnType<HealerAutomationApi['getMetrics']>;
	try {
		result = deps.automation.getMetrics();
	} catch (cause) {
		deps.notify(failureNotice(toGraphError(cause)));
		return;
	}
	if (!result.ok) {
		deps.notify(failureNotice(result.error));
		return;
	}
	deps.notify(metricsSummary(result.value));
}

/** Creates the single `sgh` protocol handler; the returned promise always resolves. */
export function createSghUriHandler(deps: UriHandlerDeps): SghUriHandler {
	return (params: Record<string, unknown>) => {
		return (async () => {
			try {
				await route(deps, params);
			} catch (cause) {
				deps.notify(failureNotice(toGraphError(cause)));
			}
		})();
	};
}
