/**
 * Single-family provider selection: exactly one wire family is constructed
 * from the stored provider value ('openai' selects the OpenAI-compatible
 * family). There is no local-to-cloud or cross-family fallback — a failed
 * probe degrades only the selected family (see the threat register).
 */
import { InPluginEmbeddingsAdapter, type InPluginLoader } from './inPluginEmbeddings';
import { OllamaAdapter } from './ollamaAdapter';
import { OpenAiAdapter } from './openAiAdapter';
import { clampBudgetMs, DisabledAiPort, type AiProviderPort, type AiTransport } from './port';
import { TribunalService } from './tribunal';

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

/** The embedding-route settings leaves the embed-port split reads. */
export interface EmbedRouteSettings {
	/** AI kill-switch; exactly `false` disables every route (absent keeps legacy construction). */
	enabled?: boolean;
	embeddingRoute: string;
	inPluginEmbeddingsEnabled: boolean;
	inPluginEmbeddingsPath: string;
	inPluginModelId: string;
}

/**
 * The embed/chat split: the embed port is the in-plugin adapter exactly when
 * an in-plugin route is enabled, otherwise the family port itself (the chat
 * port is always the family port). Selection runs at composition (onload).
 */
export function buildEmbedPort(
	settings: EmbedRouteSettings,
	familyPort: AiProviderPort,
	loader?: InPluginLoader,
): AiProviderPort {
	if (settings.enabled === false) return new DisabledAiPort();
	const route = settings.embeddingRoute;
	if (
		settings.inPluginEmbeddingsEnabled &&
		(route === 'in-plugin-path' || route === 'in-plugin-cdn')
	) {
		return new InPluginEmbeddingsAdapter({
			enabled: true,
			route,
			path: settings.inPluginEmbeddingsPath,
			// Empty falls back to the default model inside the adapter.
			modelId: settings.inPluginModelId,
			...(loader === undefined ? {} : { loader }),
		});
	}
	return familyPort;
}

/** The settings tuple the AI tribunal composition reads (ids only, never secret values). */
export interface AiTribunalSettings {
	/** AI kill-switch; exactly `false` builds disabled ports only (absent keeps legacy construction). */
	enabled?: boolean;
	provider: string;
	endpoint: string;
	model: string;
	apiKeySecretId: string;
	secondaryEndpoint: string;
	secondaryModel: string;
	secondaryApiKeySecretId: string;
	primaryTimeoutMs: number;
	secondaryTimeoutMs: number;
	strictOutputFilterEnabled: boolean;
}

/** The two tribunal ports built from settings: secondary is null unless both its leaves are set. */
export interface TribunalPorts {
	primary: AiProviderPort;
	secondary: AiProviderPort | null;
}

/**
 * Builds the primary and secondary tribunal ports from their own settings
 * tuples, in the primary provider's wire family (exactly one family per
 * stored provider). The secondary is never the primary instance reused as a
 * fake second opinion: empty secondary leaves yield `null`.
 */
export function buildTribunalPorts(
	settings: AiTribunalSettings,
	transport: AiTransport,
	getApiKey: GetApiKey,
): TribunalPorts {
	if (settings.enabled === false) {
		return { primary: new DisabledAiPort(), secondary: null };
	}
	const primary = buildFamilyPort(
		settings.provider,
		{ endpoint: settings.endpoint, model: settings.model, secretId: settings.apiKeySecretId },
		transport,
		getApiKey,
	);
	// Documented reuse: an empty secondary reference reuses the PRIMARY key
	// (same family, deliberate settings promise) - never across families,
	// which the single-family construction already prevents.
	const secondarySecretId =
		settings.secondaryApiKeySecretId.trim() === ''
			? settings.apiKeySecretId
			: settings.secondaryApiKeySecretId.trim();
	const secondary =
		settings.endpoint.trim() === ''
			? null
			: buildSecondaryPort(
					settings.provider,
					{
						endpoint: settings.secondaryEndpoint,
						model: settings.secondaryModel,
						secretId: secondarySecretId,
					},
					transport,
					getApiKey,
				);
	return { primary, secondary };
}

/** Wraps built ports in the tribunal service with settings-clamped total budgets. */
export function tribunalServiceFromPorts(
	settings: AiTribunalSettings,
	ports: TribunalPorts,
	log?: (message: string) => void,
): TribunalService {
	return new TribunalService({
		primary: ports.primary,
		secondary: ports.secondary,
		primaryTimeoutMs: clampBudgetMs(settings.primaryTimeoutMs, 10000),
		secondaryTimeoutMs: clampBudgetMs(settings.secondaryTimeoutMs, 20000),
		strictOutputFilter: settings.strictOutputFilterEnabled,
		// Route context for rationale cache keys: endpoint/family changes
		// must not resurrect rationales stored against the previous route.
		cacheKeyContext: `${settings.provider}:${settings.endpoint}:${settings.secondaryEndpoint}`,
		...(log === undefined ? {} : { log }),
	});
}

/** Builds the tribunal service with settings-clamped total budgets and the strict-filter toggle. */
export function buildTribunalService(
	settings: AiTribunalSettings,
	transport: AiTransport,
	getApiKey: GetApiKey,
	log?: (message: string) => void,
): TribunalService {
	return tribunalServiceFromPorts(settings, buildTribunalPorts(settings, transport, getApiKey), log);
}
