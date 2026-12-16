/**
 * Single-family provider selection: exactly one wire family is constructed
 * from the stored provider value ('openai' selects the OpenAI-compatible
 * family). There is no local-to-cloud or cross-family fallback — a failed
 * probe degrades only the selected family (see the threat register).
 */
import { OllamaAdapter } from './ollamaAdapter';
import { OpenAiAdapter } from './openAiAdapter';
import { DisabledAiPort, type AiProviderPort, type AiTransport } from './port';

/** One route tuple: endpoint and model plus a secret *id* (never a value). */
export interface ProviderRoute {
	endpoint: string;
	model: string;
	secretId: string;
}

/** Keychain lookup injected at composition: secret id in, value out (or null). */
export type GetApiKey = (secretId: string) => Promise<string | null>;

/** Builds the one port for `provider` over `route`; anything else is the inert disabled port. */
export function buildFamilyPort(
	provider: string,
	route: ProviderRoute,
	transport: AiTransport,
	getApiKey: GetApiKey,
): AiProviderPort {
	if (route.endpoint.trim() === '') return new DisabledAiPort();
	const deps = {
		transport,
		endpoint: route.endpoint,
		model: route.model,
		apiKeySecretId: route.secretId,
		getApiKey,
	};
	if (provider === 'openai') return new OpenAiAdapter(deps);
	if (provider === 'ollama') return new OllamaAdapter(deps);
	return new DisabledAiPort();
}

/**
 * Builds the secondary tribunal port in the primary's family from its own
 * tuple. Returns null when either secondary leaf is empty (single-verdict
 * path) or the family itself is disabled — never the primary reused.
 */
export function buildSecondaryPort(
	provider: string,
	route: ProviderRoute,
	transport: AiTransport,
	getApiKey: GetApiKey,
): AiProviderPort | null {
	if (route.endpoint.trim() === '' || route.model.trim() === '') return null;
	const port = buildFamilyPort(provider, route, transport, getApiKey);
	return port instanceof DisabledAiPort ? null : port;
}
