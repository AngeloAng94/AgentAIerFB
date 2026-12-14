// ── AgentAIer: deployment API credentials ────────────────────────────────────
// Pure helpers shared by the Convex API-key actions and the tests.
//
// Security contract:
//   • the raw secret exists only in the response that creates it;
//   • only a SHA-256 hash is persisted;
//   • verification is a constant-time comparison over hashes;
//   • secrets are never logged, never returned by queries and never exported.

import { sha256 } from "@oslojs/crypto/sha2";

export const API_KEY_PREFIX = "agai";
/** Narrow resource scope: a key may only run the deployment it belongs to. */
export const API_KEY_SCOPE = "deployment:run";
/** 32 random bytes → base64url (43 chars, no padding). */
const SECRET_BYTES = 32;

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += BASE64URL[b0 >> 2];
    out += BASE64URL[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 === undefined) break;
    out += BASE64URL[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    if (b2 === undefined) break;
    out += BASE64URL[b2 & 0x3f];
  }
  return out;
}

/** SHA-256 hex digest of the raw secret. Only this value is ever persisted. */
export function hashApiKey(raw: string): string {
  return toHex(sha256(new TextEncoder().encode(raw)));
}

/** Constant-time comparison of two hex digests. */
export function digestsMatch(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function verifyApiKey(raw: string, storedHash: string): boolean {
  if (!isWellFormedApiKey(raw)) return false;
  return digestsMatch(hashApiKey(raw), storedHash);
}

/** Mint a fresh raw secret. Requires `crypto.getRandomValues` (server-side). */
export function generateApiKey(): string {
  const bytes = new Uint8Array(SECRET_BYTES);
  crypto.getRandomValues(bytes);
  return `${API_KEY_PREFIX}_${toBase64Url(bytes)}`;
}

export function isWellFormedApiKey(raw: string): boolean {
  return new RegExp(`^${API_KEY_PREFIX}_[A-Za-z0-9_-]{20,}$`).test(raw ?? "");
}

/** Non-secret identifiers stored alongside the hash, for UI display. */
export function apiKeyIdentity(raw: string): { prefix: string; last4: string } {
  const secret = raw.startsWith(`${API_KEY_PREFIX}_`)
    ? raw.slice(API_KEY_PREFIX.length + 1)
    : raw;
  return {
    prefix: `${API_KEY_PREFIX}_${secret.slice(0, 6)}`,
    last4: secret.slice(-4),
  };
}

/** `agai_ab12cd…………4d2f` — safe to show in the UI. */
export function maskApiKey(prefix: string, last4: string): string {
  return `${prefix}${"•".repeat(12)}${last4}`;
}

/** Extract the bearer token from an Authorization header (or null). */
export function bearerToken(header: string | null | undefined): string | null {
  if (!header) return null;
  const match = /^\s*Bearer\s+(.+?)\s*$/i.exec(header);
  return match ? match[1] : null;
}
