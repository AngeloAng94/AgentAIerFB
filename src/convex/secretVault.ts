/**
 * Secret vault — encryption at rest for every persisted credential.
 *
 *   • AES-256-GCM with a random 96-bit IV per value; the authentication tag
 *     travels with the ciphertext, so a tampered value fails to decrypt instead
 *     of silently producing garbage.
 *   • The key is derived (HKDF-SHA256, purpose-bound) from the deployment
 *     environment variable `AGENTAIER_ENCRYPTION_KEY`. It is NEVER hardcoded,
 *     never stored in the database, never returned by a query, never logged.
 *   • Missing/too-short key material FAILS CLOSED: storing or reading a secret
 *     throws an explicit coded error — there is no "store it in the clear"
 *     fallback and no development default.
 *   • Purpose separation: the same env key derives different sub-keys for
 *     encryption and for outbound signing (different HKDF info), so a leaked
 *     signature cannot be used to decrypt a stored secret and vice versa.
 *
 * Implementation note: the Web Crypto API (available in both Convex runtimes,
 * verified on the deployment) is used instead of `node:crypto`, so encryption
 * works from a mutation as well as from an action. Only the key material and
 * the plaintext ever exist in memory; the database sees ciphertext alone.
 *
 * Stored format: `v1.<iv b64url>.<tag b64url>.<ciphertext b64url>`
 */

import { resolveConfig, type LLMConfig } from "./llmConfig";

export const SECRET_KEY_ENV_VAR = "AGENTAIER_ENCRYPTION_KEY";
const ALGORITHM = "AES-GCM";
const FORMAT_VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MIN_KEY_LENGTH = 16;
const SALT = new TextEncoder().encode("agentai-er:secret-vault:v1");

/** Coded failure — never a silent fallback to plaintext. */
export class SecretVaultError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(`${code}:${message}`);
    this.code = code;
    this.name = "SecretVaultError";
  }
}

/** True when key material strong enough to encrypt with is configured. */
export function encryptionKeyConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return String(env[SECRET_KEY_ENV_VAR] ?? "").length >= MIN_KEY_LENGTH;
}

// ── base64url (no Buffer: the default Convex runtime is not Node) ────────────

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64[b0 >> 2];
    out += B64[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 === undefined) break;
    out += B64[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    if (b2 === undefined) break;
    out += B64[b2 & 0x3f];
  }
  return out;
}

function base64UrlToBytes(text: string): Uint8Array {
  const lookup = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64.length; i += 1) lookup[B64.charCodeAt(i)] = i;
  const clean = text.replace(/=+$/, "");
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    const value = lookup[char.charCodeAt(0)];
    if (value < 0) throw new Error("invalid base64url");
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

// ── Key derivation ───────────────────────────────────────────────────────────

function keyMaterial(env: Record<string, string | undefined>): ArrayBuffer {
  const material = String(env[SECRET_KEY_ENV_VAR] ?? "");
  if (material === "") {
    throw new SecretVaultError(
      "SECRET_KEY_NOT_CONFIGURED",
      `Cannot store or read secrets: ${SECRET_KEY_ENV_VAR} is not configured on the deployment. Set it in the project's Keys/API keys configuration (never commit it to the repository).`,
    );
  }
  if (material.length < MIN_KEY_LENGTH) {
    throw new SecretVaultError(
      "SECRET_KEY_WEAK",
      `${SECRET_KEY_ENV_VAR} must be at least ${MIN_KEY_LENGTH} characters long.`,
    );
  }
  const bytes = new TextEncoder().encode(material);
  const buffer = new ArrayBuffer(bytes.length);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

/** HKDF-SHA256 → a purpose-bound 256-bit AES-GCM key. */
async function deriveEncryptionKey(
  purpose: string,
  env: Record<string, string | undefined>,
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", keyMaterial(env), "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: SALT as unknown as BufferSource,
      info: new TextEncoder().encode(purpose) as unknown as BufferSource,
    },
    base,
    256,
  );
  return await crypto.subtle.importKey("raw", bits, { name: ALGORITHM }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** HKDF-SHA256 → a purpose-bound HMAC-SHA256 key. */
async function deriveSigningKey(
  purpose: string,
  env: Record<string, string | undefined>,
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", keyMaterial(env), "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: SALT as unknown as BufferSource,
      info: new TextEncoder().encode(purpose) as unknown as BufferSource,
    },
    base,
    256,
  );
  return await crypto.subtle.importKey(
    "raw",
    bits,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

// ── Encrypt / decrypt ────────────────────────────────────────────────────────

/** True when the stored value already is vault ciphertext. */
export function isEncryptedSecret(value: string | undefined | null): boolean {
  return String(value ?? "").startsWith(`${FORMAT_VERSION}.`);
}

/** Encrypt a secret for storage. Returns the versioned ciphertext string. */
export async function encryptSecret(
  plaintext: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  if (plaintext === "") {
    throw new SecretVaultError("SECRET_EMPTY", "An empty secret is not stored.");
  }
  const key = await deriveEncryptionKey("secret-encryption", env);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: ALGORITHM, iv }, key, new TextEncoder().encode(plaintext)),
  );
  const ciphertext = sealed.slice(0, sealed.length - TAG_BYTES);
  const tag = sealed.slice(sealed.length - TAG_BYTES);
  return [
    FORMAT_VERSION,
    bytesToBase64Url(iv),
    bytesToBase64Url(tag),
    bytesToBase64Url(ciphertext),
  ].join(".");
}

/**
 * Decrypt a stored secret.
 *
 * A value that is not vault ciphertext (a legacy plaintext row, or tampered
 * data) is REFUSED: the runtime never reads an unencrypted credential, so a
 * missed migration is a visible error rather than a silent regression.
 */
export async function decryptSecret(
  stored: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const parts = String(stored ?? "").split(".");
  if (parts.length !== 4 || parts[0] !== FORMAT_VERSION) {
    throw new SecretVaultError(
      "SECRET_NOT_ENCRYPTED",
      "The stored credential is not vault ciphertext. Re-save it in Settings so it is encrypted at rest.",
    );
  }
  const key = await deriveEncryptionKey("secret-encryption", env);
  let iv: Uint8Array;
  let tag: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    iv = base64UrlToBytes(parts[1]);
    tag = base64UrlToBytes(parts[2]);
    ciphertext = base64UrlToBytes(parts[3]);
  } catch {
    throw new SecretVaultError("SECRET_UNDECRYPTABLE", "The stored secret is malformed.");
  }
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new SecretVaultError("SECRET_UNDECRYPTABLE", "The stored secret is malformed.");
  }
  const sealed = new Uint8Array(ciphertext.length + tag.length);
  sealed.set(ciphertext, 0);
  sealed.set(tag, ciphertext.length);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: ALGORITHM, iv: iv as unknown as BufferSource },
      key,
      sealed as unknown as BufferSource,
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new SecretVaultError(
      "SECRET_UNDECRYPTABLE",
      "The stored secret could not be decrypted: the value was modified, or the encryption key changed.",
    );
  }
}

/** `sha256=<hex>` HMAC over an outbound payload (purpose-bound key). */
export async function signPayload(
  payload: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const key = await deriveSigningKey("outbound-signing", env);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload) as unknown as BufferSource,
  );
  return `sha256=${toHex(new Uint8Array(signature))}`;
}

// ── Owner-scoped resolution (the ONLY way a plaintext secret is produced) ────

export interface VaultRow {
  name: string;
  valueCipher: string;
}

/** Decrypt one stored row, or `undefined` when the owner has none. */
export async function plaintextFromVault(
  row: VaultRow | null | undefined,
): Promise<string | undefined> {
  if (!row) return undefined;
  return await decryptSecret(row.valueCipher);
}

/**
 * Effective LLM configuration for one verified owner.
 *
 * `settingsRow` comes from the owner's `settings` row and never contains the
 * credential; `vaultRow` is the owner's encrypted `llm.apiKey` secret. Only a
 * caller that has already established WHO the owner is can produce a config
 * with a usable key — there is no code path that reads another user's secret.
 */
export async function resolveOwnerConfig(
  settingsRow: Record<string, unknown> | null | undefined,
  vaultRow: VaultRow | null | undefined,
  /**
   * Owner-level policy that is NOT a setting: `demoAccount` marks a demo
   * workspace, whose runs never spend the deployment's platform credential
   * (see lib/agent/demoWorkspace). It is resolved server-side only.
   */
  options: { demoAccount?: boolean } = {},
): Promise<LLMConfig> {
  const apiKey = await plaintextFromVault(vaultRow);
  return resolveConfig(
    {
      ...(settingsRow ?? {}),
      ...(apiKey ? { llmApiKey: apiKey } : {}),
    } as never,
    { demoAccount: options.demoAccount === true },
  );
}
