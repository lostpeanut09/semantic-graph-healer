import { Notice } from 'obsidian';
import type { App, Plugin } from 'obsidian';
import { parseJsonSafe, settingsSchema } from '../model/schemas';
import { DEFAULT_SETTINGS, type PluginSettings } from '../types';

/** D-09: the secret id the legacy plaintext `ai.apiKey` migrates into. */
export const AI_PROVIDER_KEY_ID = 'ai-provider-key';

/** Locked sghk1 format (user decision 2026-10-31): prefix + base64 of the byte layout below. */
export const SGHK1_PREFIX = 'sghk1:';
/** PBKDF2-HMAC-SHA512 iteration count for the fallback key derivation. */
export const PBKDF2_ITERATIONS = 220000;
/** Per-record PBKDF2 salt length in bytes. */
export const SALT_BYTES = 16;
/** AES-GCM initialization-vector (nonce) length in bytes. */
export const IV_BYTES = 12;
/** AES-GCM authentication tag length in bytes. */
export const TAG_BYTES = 16;
/** Length of the 32-byte PBKDF2 seed persisted in `ai.fallbackSeed`. */
export const SEED_BYTES = 32;

/**
 * Record layout (locked decision, D-08/Q2): `sghk1:` + base64([16B salt][12B IV][16B tag][ciphertext]).
 * AES-GCM's WebCrypto `encrypt` appends the tag to the ciphertext; we split it back out so the
 * versioned wire format stays exactly as locked. PBKDF2-HMAC-SHA512 at 220,000 iterations derives
 * a 256-bit AES key from the seed in `ai.fallbackSeed` and the per-record salt.
 */
const DISCLOSURE_MESSAGE =
	'This device has no OS keychain; your key is protected with device-local obfuscation-grade encryption only. ' +
	'The key material lives in data.json, which syncs with your vault — this is not keychain-equivalent protection.';

/** Read/write access to the live settings object; the sghk1 fallback record persists through it. */
export interface SettingsAccessor {
	read(): PluginSettings;
	write(next: PluginSettings): void | Promise<void>;
	/**
	 * Optional fresh-read mutation: the host applies `mutate` to the settings as
	 * persisted NOW (serialized with every other settings write) instead of a
	 * snapshot read earlier. Without it the service falls back to
	 * `write(mutate(read()))`, which is only safe when nothing else writes.
	 */
	update?(
		mutate: (current: PluginSettings) => PluginSettings | Promise<PluginSettings>,
	): void | Promise<void>;
}

/**
 * D-09: move the legacy plaintext `ai.apiKey` into the store on load, once.
 * Both guards matter: "field present" avoids touching clean vaults, and "nothing stored yet"
 * stops a reload from overwriting a key the user has since rotated.
 *
 * WR-03: the stored-secret guard decides only whether to WRITE. The plaintext strip runs on
 * every load where the field is present, from the latest snapshot: a crash between
 * `keychain.set()` and `saveData()`, or a restored synced backup, must never leave the
 * plaintext key on disk forever.
 */
export async function migrateApiKeyToKeychain(plugin: Plugin, keychain: KeychainService): Promise<boolean> {
	const raw: unknown = await plugin.loadData();
	parseJsonSafe(raw, settingsSchema, DEFAULT_SETTINGS); // INF-10: validate at the boundary
	const data: Record<string, unknown> =
		typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
	const ai = data.ai;
	const aiRecord: Record<string, unknown> | null =
		typeof ai === 'object' && ai !== null ? (ai as Record<string, unknown>) : null;
	const value = aiRecord?.apiKey;
	if (typeof value !== 'string') return false;

	const alreadyStored = (await keychain.get(AI_PROVIDER_KEY_ID)) !== null;
	if (!alreadyStored) await keychain.set(AI_PROVIDER_KEY_ID, value);

	// `keychain.set()` may persist the sghk1 fallback through SettingsAccessor.write (which is
	// `plugin.saveData()` in production). Save from a fresh read so that record is not destroyed
	// by a snapshot captured before the write (03-VERIFICATION CR-01).
	const latest: unknown = await plugin.loadData();
	const latestData: Record<string, unknown> =
		typeof latest === 'object' && latest !== null ? (latest as Record<string, unknown>) : data;
	const latestAi = latestData.ai;
	const latestAiRecord: Record<string, unknown> | null =
		typeof latestAi === 'object' && latestAi !== null
			? (latestAi as Record<string, unknown>)
			: aiRecord;
	const strippedAi: Record<string, unknown> = { ...latestAiRecord };
	delete strippedAi.apiKey;
	// G-01: link the stored key to the reference the settings UI reads. A non-empty reference is
	// the user's own choice (possibly a rotated key) and is never overwritten.
	if (typeof strippedAi.apiKeySecretId !== 'string' || strippedAi.apiKeySecretId === '') {
		strippedAi.apiKeySecretId = AI_PROVIDER_KEY_ID;
	}
	await plugin.saveData({ ...latestData, ai: strippedAi });
	return !alreadyStored;
}

/**
 * G-01/WR-05: heal a legacy plaintext value left in `ai.apiKeySecretId` by the old control.
 * The reference field is allowed to persist (D-09); the VALUE never is. Reads the reference
 * through the boundary schema (INF-10: a null or string ai section normalizes instead of
 * throwing), then moves a non-resolving value into the store under {@link AI_PROVIDER_KEY_ID}
 * and rewrites the reference.
 *
 * `primaryStoredThisLoad` is the single precedence input between the two healing paths: when a
 * migration already stored the primary on this load, a legacy reference must never overwrite it
 * (the reference is still rewritten so no plaintext remains).
 *
 * Returns whether it rewrote data.json.
 */
export async function sanitizeApiKeySecretId(
	plugin: Plugin,
	keychain: KeychainService,
	primaryStoredThisLoad = false,
): Promise<boolean> {
	const raw: unknown = await plugin.loadData();
	const reference = parseJsonSafe(raw, settingsSchema, DEFAULT_SETTINGS).ai.apiKeySecretId;
	// An empty reference addresses nothing; the plugin's own id is a reference, not a value (a
	// device-local keychain may legitimately lack it on a new device); a resolving id is a key.
	if (reference === '' || reference === AI_PROVIDER_KEY_ID) return false;
	if ((await keychain.get(reference)) !== null) return false;

	if (!primaryStoredThisLoad) await keychain.set(AI_PROVIDER_KEY_ID, reference);

	// `keychain.set()` may persist the sghk1 fallback through the settings accessor (which is
	// `plugin.saveData()` in production): save from a fresh read so that record is not destroyed
	// by a snapshot captured before the write (03-VERIFICATION CR-01). Merge into the raw file
	// so unrecognized keys survive, exactly as setControlValue does.
	const latest: unknown = await plugin.loadData();
	const latestData: Record<string, unknown> =
		latest && typeof latest === 'object' && !Array.isArray(latest)
			? (latest as Record<string, unknown>)
			: {};
	const latestAi = latestData.ai;
	const aiRecord: Record<string, unknown> =
		latestAi && typeof latestAi === 'object' && !Array.isArray(latestAi)
			? (latestAi as Record<string, unknown>)
			: parseJsonSafe(latest, settingsSchema, DEFAULT_SETTINGS).ai;
	await plugin.saveData({ ...latestData, ai: { ...aiRecord, apiKeySecretId: AI_PROVIDER_KEY_ID } });
	return true;
}

function toBase64(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/**
 * Persisted base64 is untrusted input (data.json syncs and is hand-editable): decode failures
 * read as `null` so a corrupt record or seed can never throw out of `get()`/`set()` (CR-01).
 */
function decodeBase64(value: string): Uint8Array<ArrayBuffer> | null {
	try {
		const binary = atob(value);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes;
	} catch {
		return null;
	}
}

async function deriveFallbackKey(
	seed: Uint8Array<ArrayBuffer>,
	salt: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
	const material = await crypto.subtle.importKey('raw', seed, 'PBKDF2', false, ['deriveBits']);
	const bits = await crypto.subtle.deriveBits(
		{ name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-512' },
		material,
		256,
	);
	return crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

interface FallbackRecord {
	salt: Uint8Array<ArrayBuffer>;
	iv: Uint8Array<ArrayBuffer>;
	tag: Uint8Array<ArrayBuffer>;
	ciphertext: Uint8Array<ArrayBuffer>;
}

/**
 * D-08/D-10: device-local credential store. `app.secretStorage` (Electron `safeStorage` on
 * desktop) is the sole primary path; the sghk1 record is a documented obfuscation-grade
 * fallback, never a silent plaintext substitute.
 *
 * WebCrypto operations are asynchronous, so `get`/`set` return promises; this is required by the
 * mandated `crypto.subtle` primitives (a synchronous `void` fallback cannot exist).
 */
export class KeychainService {
	constructor(
		private readonly app: App,
		private readonly settings: SettingsAccessor,
	) {}

	/** Never throws to its caller: an unavailable store simply reads as "no secret". */
	async get(id: string): Promise<string | null> {
		let primary: string | null = null;
		try {
			const stored = this.app.secretStorage.getSecret(id);
			// An empty stored value is indistinguishable from absent for callers: the host
			// stores '' when a secret was blanked, and '' is not a usable key.
			if (stored !== null && stored !== undefined && stored !== '') primary = stored;
		} catch {
			/* fall through to the fallback record */
		}
		// WR-02: a fallback record exists only while the last write for this id was
		// unconfirmed, so it is fresher than any primary value the host may still hold.
		const fallback = await this.readFallback(id);
		return fallback ?? primary;
	}

	/**
	 * The try/catch covers the two real throws ("Secure storage is not available." and an
	 * invalid id); the read-back covers a keychain write failure that `setSecret` reports only
	 * as a fire-and-forget rejected promise (03-RESEARCH Pitfall P4).
	 */
	async set(id: string, value: string): Promise<'secret-storage' | 'fallback'> {
		if (!KeychainService.isValidId(id)) throw new Error(`invalid secret id: ${id}`);
		try {
			this.app.secretStorage.setSecret(id, value);
			if (this.app.secretStorage.getSecret(id) === value) {
				// WR-02: a confirmed primary write makes an older fallback record stale.
				await this.clearFallback(id);
				return 'secret-storage';
			}
		} catch {
			/* fall through to the fallback path */
		}
		await this.writeFallback(id, value);
		return 'fallback';
	}

	/**
	 * Drops the plugin's reference to a key: only the plugin-owned sghk1 fallback record is
	 * removed. The SecretStorage entry is shared across plugins and the public API has no
	 * delete, so it is never overwritten here (do not "fix" this into `setSecret(id, '')`).
	 */
	async clear(id: string): Promise<void> {
		if (!KeychainService.isValidId(id)) throw new Error(`invalid secret id: ${id}`);
		await this.clearFallback(id);
	}

	/** D-13's redaction source: ids only, never values. */
	registeredIds(): string[] {
		try {
			return this.app.secretStorage.listSecrets();
		} catch {
			// The logger calls this on every emission; a failing registry reads as "no ids"
			// instead of throwing while reporting an error (WR-04).
			return [];
		}
	}

	/** Obsidian's own predicate, copied verbatim from the installed implementation. */
	private static isValidId(id: string): boolean {
		return /^[a-z0-9-]+$/.test(id) && id.length <= 64;
	}

	/**
	 * WR-01: the fallback map is a plain object, so a bare `keys[id]` lookup returns inherited
	 * Object.prototype members for ids like `constructor` (which the id predicate accepts) and
	 * `parseRecord` then throws on a function. One own-property rule for read, write and clear.
	 */
	private ownFallback(id: string): string | undefined {
		const keys = this.settings.read().ai.fallbackKeys;
		return Object.prototype.hasOwnProperty.call(keys, id) ? keys[id] : undefined;
	}

	private parseRecord(record: string): FallbackRecord | null {
		if (!record.startsWith(SGHK1_PREFIX)) return null;
		const bytes = decodeBase64(record.slice(SGHK1_PREFIX.length));
		if (!bytes) return null;
		const header = SALT_BYTES + IV_BYTES + TAG_BYTES;
		if (bytes.length < header) return null;
		return {
			salt: bytes.subarray(0, SALT_BYTES),
			iv: bytes.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES),
			tag: bytes.subarray(SALT_BYTES + IV_BYTES, header),
			ciphertext: bytes.subarray(header),
		};
	}

	private async readFallback(id: string): Promise<string | null> {
		const settings = this.settings.read();
		const record = this.ownFallback(id);
		const seed = settings.ai.fallbackSeed;
		if (!record || !seed) return null;
		const parsed = this.parseRecord(record);
		if (!parsed) return null;
		const seedBytes = decodeBase64(seed);
		if (!seedBytes || seedBytes.length !== SEED_BYTES) return null;
		try {
			const key = await deriveFallbackKey(seedBytes, parsed.salt);
			const sealed = new Uint8Array(parsed.ciphertext.length + TAG_BYTES);
			sealed.set(parsed.ciphertext, 0);
			sealed.set(parsed.tag, parsed.ciphertext.length);
			const plain = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: parsed.iv, tagLength: TAG_BYTES * 8 },
				key,
				sealed,
			);
			return new TextDecoder().decode(plain);
		} catch {
			return null;
		}
	}

	private async writeFallback(id: string, value: string): Promise<void> {
		// The whole seal runs inside the serialized commit: the seed is read from
		// the freshly persisted settings, minted only when absent, and never
		// overwritten from a snapshot captured before a concurrent change. The
		// seed is the only wrapping material for every existing record, so a
		// stale write would leave the sibling records permanently undecryptable.
		let disclosed = false;
		await this.commitFallback(async (current) => {
			const persistedSeed = current.ai.fallbackSeed;
			let seed = persistedSeed;
			let seedBytes = persistedSeed === null ? null : decodeBase64(persistedSeed);
			if (!seedBytes || seedBytes.length !== SEED_BYTES) {
				// The seed is the only key-wrapping material; there is no trustworthy device-bound
				// source when SecretStorage is absent. Mint once (or re-mint over a corrupt or
				// wrong-length persisted value), persist, and disclose honestly. WR-02: a
				// wrong-length seed would write a record that can never be read back.
				const minted = crypto.getRandomValues(new Uint8Array(SEED_BYTES));
				seed = toBase64(minted);
				seedBytes = minted;
				disclosed = true;
			}
			const existingRecord = Object.prototype.hasOwnProperty.call(current.ai.fallbackKeys, id)
				? current.ai.fallbackKeys[id]
				: undefined;
			const existing = existingRecord ? this.parseRecord(existingRecord) : null;
			const salt = existing?.salt ?? crypto.getRandomValues(new Uint8Array(SALT_BYTES));
			const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
			const key = await deriveFallbackKey(seedBytes, salt);
			const sealed = new Uint8Array(
				await crypto.subtle.encrypt(
					{ name: 'AES-GCM', iv },
					key,
					new Uint8Array(new TextEncoder().encode(value)),
				),
			);
			const ciphertext = sealed.subarray(0, sealed.length - TAG_BYTES);
			const tag = sealed.subarray(sealed.length - TAG_BYTES);
			const record = new Uint8Array(SALT_BYTES + IV_BYTES + TAG_BYTES + ciphertext.length);
			record.set(salt, 0);
			record.set(iv, SALT_BYTES);
			record.set(tag, SALT_BYTES + IV_BYTES);
			record.set(ciphertext, SALT_BYTES + IV_BYTES + TAG_BYTES);
			return {
				...current,
				ai: {
					...current.ai,
					fallbackKeys: { ...current.ai.fallbackKeys, [id]: SGHK1_PREFIX + toBase64(record) },
					fallbackSeed: seed,
				},
			};
		});
		// Outside the critical section: the disclosure fires once per mint that actually committed.
		if (disclosed) new Notice(DISCLOSURE_MESSAGE);
	}

	/**
	 * WR-02: drop the record a confirmed primary write just superseded. One write, and only
	 * when a record for this id exists, so a normal keychain save touches nothing.
	 */
	private async clearFallback(id: string): Promise<void> {
		if (this.ownFallback(id) === undefined) return;
		await this.commitFallback((current) => {
			const remaining = { ...current.ai.fallbackKeys };
			delete remaining[id];
			return { ...current, ai: { ...current.ai, fallbackKeys: remaining } };
		});
	}

	/**
	 * The one commit for fallback mutations: a host with `update` applies the
	 * mutator to the freshly persisted settings (serialized with every other
	 * settings write), so a synced change or a sibling record is never
	 * clobbered by a stale snapshot. Plain read/write doubles keep working.
	 */
	private async commitFallback(
		mutate: (current: PluginSettings) => PluginSettings | Promise<PluginSettings>,
	): Promise<void> {
		if (this.settings.update) {
			await this.settings.update(mutate);
			return;
		}
		await this.settings.write(await mutate(this.settings.read()));
	}
}
