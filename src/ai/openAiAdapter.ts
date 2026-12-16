/**
 * OpenAI-compatible route family (LocalAI, LM Studio, disclosed cloud):
 * `GET /v1/models` probe, batch `POST /v1/embeddings`, and
 * `POST /v1/chat/completions`. Shares the Ollama adapter's transport,
 * memoized-probe, auth, and timeout discipline by inheritance — only the
 * wire paths, probe parse, and response normalization differ. Every failure
 * returns a typed `Result`; headers and key material never enter an error.
 */
import * as z from 'zod/mini';
import { OllamaAdapter, type OllamaAdapterDeps } from './ollamaAdapter';
import {
	errAi,
	okAi,
	type AiProviderPort,
	type ChatResult,
	type TribunalChatRequest,
} from './port';

/** Injected collaborators (same shape as the Ollama family, by design). */
export type OpenAiAdapterDeps = OllamaAdapterDeps;

const MALFORMED = 'malformed provider response';
const modelsSchema = z.object({ data: z.optional(z.array(z.object({ id: z.string() }))) });
const embedSchema = z.object({
	data: z.array(z.object({ embedding: z.array(z.number()), index: z.number() })),
});
const chatSchema = z.object({
	model: z.optional(z.string()),
	choices: z.array(z.object({ message: z.object({ content: z.string() }) })),
	usage: z.optional(
		z.object({
			prompt_tokens: z.optional(z.number()),
			completion_tokens: z.optional(z.number()),
		}),
	),
});

/**
 * OpenAI-compatible wire-family port (`/v1/models` probe, `/v1/embeddings`,
 * `/v1/chat/completions`) over the Ollama family's transport/probe/auth
 * discipline, with index-exact embedding alignment at the boundary.
 */
export class OpenAiAdapter extends OllamaAdapter implements AiProviderPort {
	constructor(deps: OpenAiAdapterDeps) {
		super(deps);
	}

	protected override probePath(): string {
		return '/v1/models';
	}

	protected override parseProbeModels(json: unknown): string[] | null {
		const parsed = modelsSchema.safeParse(json);
		return parsed.success ? (parsed.data.data ?? []).map((m) => m.id) : null;
	}

	override async embed(texts: readonly string[]) {
		await this.ensureProbe();
		if (this.probeState !== 'ok') return errAi(this.unavailable());
		const missing = this.missingModelReason();
		if (missing !== undefined) return errAi({ kind: 'unavailable', reason: missing });
		if (texts.length === 0) return okAi([]);
		const res = await this.post('/v1/embeddings', { model: this.modelId, input: [...texts] });
		if (!res.ok) return res;
		const parsed = embedSchema.safeParse(res.value);
		if (!parsed.success || parsed.data.data.length !== texts.length) {
			return errAi({ kind: 'malformed', message: MALFORMED });
		}
		// The index set must be exactly {0..n-1}: duplicate, missing,
		// negative, or out-of-range indices would silently misalign
		// vectors to texts after sorting.
		const indices = new Set(parsed.data.data.map((entry) => entry.index));
		if (
			indices.size !== texts.length ||
			parsed.data.data.some(
				(entry) =>
					!Number.isInteger(entry.index) || entry.index < 0 || entry.index >= texts.length,
			)
		) {
			return errAi({ kind: 'malformed', message: MALFORMED });
		}
		const sorted = [...parsed.data.data].sort((a, b) => a.index - b.index);
		const vectors = this.toVectors(sorted.map((entry) => entry.embedding));
		if (vectors === null) return errAi({ kind: 'malformed', message: MALFORMED });
		return okAi(vectors);
	}

	override async chat(req: TribunalChatRequest) {
		await this.ensureProbe();
		if (this.probeState !== 'ok') return errAi(this.unavailable());
		const missing = this.missingModelReason();
		if (missing !== undefined) return errAi({ kind: 'unavailable', reason: missing });
		const res = await this.post('/v1/chat/completions', {
			model: this.modelId,
			messages: [{ role: 'user', content: req.prompt }],
		});
		if (!res.ok) return res;
		const parsed = chatSchema.safeParse(res.value);
		const first = parsed.success ? parsed.data.choices[0] : undefined;
		if (!parsed.success || first === undefined) {
			return errAi({ kind: 'malformed', message: MALFORMED });
		}
		const usage = parsed.data.usage;
		const result: ChatResult = {
			text: first.message.content,
			model: parsed.data.model ?? this.modelId,
			...(usage?.prompt_tokens === undefined ? {} : { promptTokens: usage.prompt_tokens }),
			...(usage?.completion_tokens === undefined
				? {}
				: { completionTokens: usage.completion_tokens }),
		};
		return okAi(result);
	}
}
