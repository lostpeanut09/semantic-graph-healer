import { z } from 'zod';

/**
 * RED stub — deliberately incomplete so the boundary tests fail on their assertions.
 * Replaced by the real Zod schemas in the GREEN step.
 */
export const AI_PROVIDERS = ['disabled', 'ollama', 'openai'] as const;

export const settingsSchema = z.object({
	ai: z.object({}),
	diagnostics: z.object({}),
	thresholds: z.object({}),
});

export const edgeCandidateSchema = z.object({});

export const typedEdgeSchema = z.object({ confidence: z.number() });

export function parseJsonSafe<T>(
	raw: unknown,
	schema: z.ZodType<T>,
	fallback: T,
	onError?: (message: string) => void,
): T {
	// RED: no validation, no fallback, no error reporting.
	return raw as T;
}
