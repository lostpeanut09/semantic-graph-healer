import * as z from 'zod/mini';
import { AI_PROVIDERS, PROFILE_IDS, parseJsonSafe, settingsSchema } from './model/schemas';

export { AI_PROVIDERS, PROFILE_IDS, parseJsonSafe, settingsSchema };

/** The validated settings shape inferred from {@link settingsSchema}. */
export type PluginSettings = z.infer<typeof settingsSchema>;

// Each section must be present for its per-leaf `.catch()` defaults to be applied: parse `{}`
// for every section, so every leaf resolves to the same values the old literal carried.
const DEFAULT_SETTINGS: PluginSettings = settingsSchema.parse({
	ai: {},
	diagnostics: {},
	thresholds: {},
	repair: {},
	profile: {},
});

export { DEFAULT_SETTINGS };
