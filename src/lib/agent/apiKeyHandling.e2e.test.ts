// ── AgentAIer: LLM API key handling (regression) ─────────────────────────────
//
// Settings → AI Configuration → Live Mode used to fail with the raw Node error
// `Invalid character in header content ["Authorization"]` when the pasted
// credential carried copy/paste formatting (a line break, a tab, a zero-width
// joiner, a BOM). That is a credential-transport problem, not a provider
// problem: the key must be normalized safely, and anything that still cannot be
// sent must fail with LLM_KEY_INVALID_FORMAT — never with the raw exception and
// never with any part of the credential in the message.
//
// These tests cover the shared helper (B–G, H), the real Settings/vault path
// (J), the read path for already-stored credentials (K), the provider transport
// (A, H, I, L, M) and the header-error mapping.

/// <reference types="vite/client" />

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api } from "../../convex/_generated/api";
import {
  chatCompletion,
  resolveConfig,
  type ProviderTransport,
} from "../../convex/llm";
import { decryptSecret, encryptSecret } from "../../convex/secretVault";
import {
  API_KEY_FORMAT_MESSAGE,
  LLM_KEY_INVALID_FORMAT,
  normalizeAndValidateApiKey,
  normalizeApiKey,
} from "./normalizeApiKey";
import { AGENT_ERROR_CODES, agentError } from "./errors";
import {
  ALICE,
  clearLlmEnv,
  createAgent,
  newBackend,
  startProvider,
  type Backend,
} from "./harness";

const restoreEnv = clearLlmEnv();
const savedLlmPrivate = process.env.AGENT_LLM_ALLOW_PRIVATE;
beforeAll(() => {
  // The scripted provider is a loopback server: the LLM address guard is opened
  // explicitly, exactly as the other credential suites do.
  process.env.AGENT_LLM_ALLOW_PRIVATE = "1";
});
afterAll(() => {
  if (savedLlmPrivate === undefined) delete process.env.AGENT_LLM_ALLOW_PRIVATE;
  else process.env.AGENT_LLM_ALLOW_PRIVATE = savedLlmPrivate;
  restoreEnv();
});

/** The credential from the bug report. */
const CLEAN_KEY = "sk-proj-AbC123xyz";
/** Anything that is not printable ASCII must be refused. */
const INVALID_KEY = "sk-proj-AbC123\u2022xyz";
const PROVIDER_REPLY = JSON.stringify({ reasoning: "Answer", finalOutput: "Done." });

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

type RawReply = { status: number; text: string };

/** The provider transport seam (same shape the security suite uses). */
function transport(impl: () => RawReply): ProviderTransport {
  return async (url) => {
    const reply = impl();
    return {
      status: reply.status,
      ok: reply.status >= 200 && reply.status < 300,
      headers: {},
      text: reply.text,
      finalUrl: url,
      redirects: 0,
      pinnedAddress: "203.0.113.10",
    };
  };
}

const jsonReply = (body: unknown, status = 200): RawReply => ({
  status,
  text: JSON.stringify(body),
});

const MESSAGES = [{ role: "user" as const, content: "hello" }];

/**
 * A Live config that passes the real address guard (a resolvable provider host);
 * the transport seam replaces the socket, so nothing leaves the process.
 */
function liveConfig(apiKey: string) {
  return resolveConfig({
    llmMode: "live",
    llmApiKey: apiKey,
    llmBaseUrl: "https://api.openai.com/v1",
    llmModel: "test-model",
    llmProvider: "openai",
  });
}

/** Save `key` through the REAL Settings mutation and run a REAL Live execution. */
async function runLiveWithSavedKey(key: string) {
  const provider = await startProvider([PROVIDER_REPLY]);
  try {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "API key handling agent",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    // Configure the scripted provider as this owner's Live LLM — the credential
    // goes through the real Settings mutation, exactly as the UI does it.
    await client.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: provider.baseUrl,
      llmModel: "gpt-4o-mini",
      llmApiKey: key,
      llmMode: "live",
    });
    const result = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Say ok.",
    });
    return {
      status: result.status,
      authorization: provider.requests[0]?.authorization ?? null,
      calls: provider.requests.length,
      backend,
      client,
    };
  } finally {
    await provider.close();
  }
}

async function vaultRows(backend: Backend) {
  return (await backend.run(async (ctx) => ctx.db.query("secrets").collect())) as Array<{
    valueCipher: string;
    name: string;
  }>;
}

describe("BUG 2 — API key normalization", () => {
  it("TEST A — a clean key is sent exactly as typed, with no rewriting", async () => {
    // No character of a legitimate credential is altered.
    const check = normalizeAndValidateApiKey(CLEAN_KEY);
    expect(check.ok).toBe(true);
    expect(check.key).toBe(CLEAN_KEY);

    const run = await runLiveWithSavedKey(CLEAN_KEY);
    expect(run.status).toBe("completed");
    expect(run.calls).toBe(1);
    expect(run.authorization).toBe(`Bearer ${CLEAN_KEY}`);
  });

  it("TEST B — an internal LF is formatting, not part of the credential", async () => {
    const formatted = "sk-proj-AbC123\nxyz";
    expect(normalizeApiKey(formatted)).toBe(CLEAN_KEY);
    const run = await runLiveWithSavedKey(formatted);
    expect(run.status).toBe("completed");
    expect(run.authorization).toBe(`Bearer ${CLEAN_KEY}`);
  });

  it("TEST C — CRLF normalizes the same way", async () => {
    const formatted = "sk-proj-AbC123\r\nxyz";
    expect(normalizeApiKey(formatted)).toBe(CLEAN_KEY);
    const run = await runLiveWithSavedKey(formatted);
    expect(run.status).toBe("completed");
    expect(run.authorization).toBe(`Bearer ${CLEAN_KEY}`);
  });

  it("TEST D — a tab normalizes the same way", async () => {
    const formatted = "sk-proj-AbC123\txyz";
    expect(normalizeApiKey(formatted)).toBe(CLEAN_KEY);
    const run = await runLiveWithSavedKey(formatted);
    expect(run.status).toBe("completed");
    expect(run.authorization).toBe(`Bearer ${CLEAN_KEY}`);
  });

  it("TEST E — a zero-width space (U+200B) is removed", async () => {
    const formatted = "sk-proj-AbC123\u200Bxyz";
    expect(normalizeApiKey(formatted)).toBe(CLEAN_KEY);
    const run = await runLiveWithSavedKey(formatted);
    expect(run.status).toBe("completed");
    expect(run.authorization).toBe(`Bearer ${CLEAN_KEY}`);
  });

  it("TEST F — BOM, ZWNJ/ZWJ, word joiner and soft hyphen are all removed", async () => {
    const invisibles = ["\uFEFF", "\u200C", "\u200D", "\u2060", "\u00AD"];
    for (const character of invisibles) {
      const formatted = `sk-proj-AbC123${character}xyz`;
      expect(normalizeApiKey(formatted), JSON.stringify(character)).toBe(CLEAN_KEY);
    }
    // …and a single credential carrying all of them still reaches the provider
    // as the exact clean value.
    const formatted = `\uFEFFsk-proj-\u200BAbC\u200C123\u200Dxyz\u2060\u00AD`;
    expect(normalizeApiKey(formatted)).toBe(CLEAN_KEY);
    const run = await runLiveWithSavedKey(formatted);
    expect(run.status).toBe("completed");
    expect(run.authorization).toBe(`Bearer ${CLEAN_KEY}`);
  });

  it("TEST G — a trailing newline (and surrounding spaces) is removed", async () => {
    const formatted = "  sk-proj-AbC123xyz\n";
    expect(normalizeApiKey(formatted)).toBe(CLEAN_KEY);
    const run = await runLiveWithSavedKey(formatted);
    expect(run.status).toBe("completed");
    expect(run.authorization).toBe(`Bearer ${CLEAN_KEY}`);
  });

  it("TEST H — an invalid visible character is refused with LLM_KEY_INVALID_FORMAT and no request", async () => {
    const check = normalizeAndValidateApiKey(INVALID_KEY);
    expect(check.ok).toBe(false);
    expect(check.code).toBe(LLM_KEY_INVALID_FORMAT);

    // 1. The transport seam is never reached.
    let called = 0;
    await expect(
      chatCompletion(liveConfig(INVALID_KEY), MESSAGES, undefined, transport(() => {
        called += 1;
        return jsonReply({});
      })),
    ).rejects.toMatchObject({ code: LLM_KEY_INVALID_FORMAT });
    expect(called).toBe(0);

    // 2. The real Settings save refuses it and stores nothing at all.
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const error = await client
      .mutation(api.settings.save, {
        llmProvider: "openai",
        llmApiKey: INVALID_KEY,
        llmMode: "live",
      })
      .then(() => null)
      .catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect(String(error?.message)).toMatch(new RegExp(LLM_KEY_INVALID_FORMAT));
    expect(await vaultRows(backend)).toHaveLength(0);

    // 3. Test Connection fails fast WITHOUT contacting a real endpoint.
    const provider = await startProvider(["ok"]);
    try {
      const result = await client.action(api.settings.testConnectionAction, {
        llmProvider: "openai-compatible",
        llmBaseUrl: provider.baseUrl,
        llmModel: "gpt-4o-mini",
        llmApiKey: INVALID_KEY,
        llmMode: "live",
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe(LLM_KEY_INVALID_FORMAT);
      expect(provider.requests).toHaveLength(0);
    } finally {
      await provider.close();
    }
  });

  it("TEST I — no key material, invalid character or header text leaks into a result", async () => {
    const marker = "sk-proj-SECRETPART";
    const invalid = `${marker}\u2022tail`;

    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const saveError = await client
      .mutation(api.settings.save, {
        llmProvider: "openai",
        llmApiKey: invalid,
        llmMode: "live",
      })
      .then(() => null)
      .catch((err: Error) => err);

    const provider = await startProvider(["ok"]);
    let testResult: { ok: boolean; code?: string; message: string };
    try {
      testResult = await client.action(api.settings.testConnectionAction, {
        llmProvider: "openai-compatible",
        llmBaseUrl: provider.baseUrl,
        llmModel: "gpt-4o-mini",
        llmApiKey: invalid,
        llmMode: "live",
      });
    } finally {
      await provider.close();
    }

    const surface = JSON.stringify({
      saveError: String(saveError?.message ?? ""),
      testResult,
    });
    expect(surface).not.toContain(invalid);
    expect(surface).not.toContain(marker);
    expect(surface).not.toContain("\u2022");
    expect(surface).not.toContain("Authorization");
    expect(surface).not.toMatch(/invalid character in header content/i);
    // The safe, value-free explanation is what surfaces instead.
    expect(surface).toContain(API_KEY_FORMAT_MESSAGE);
  });

  it("TEST J — a formatted credential is normalized BEFORE encryption and decrypts to the clean value", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);

    await client.mutation(api.settings.save, {
      llmProvider: "openai",
      llmApiKey: "sk-proj-AbC123\r\nxyz",
      llmMode: "live",
    });

    const rows = await vaultRows(backend);
    expect(rows).toHaveLength(1);
    // Ciphertext only: the clean value is nowhere in the stored row…
    expect(rows[0].valueCipher.startsWith("v1.")).toBe(true);
    expect(rows[0].valueCipher).not.toContain(CLEAN_KEY);
    // …and the vault decrypts to the NORMALIZED credential, not the formatted one.
    expect(await decryptSecret(rows[0].valueCipher)).toBe(CLEAN_KEY);
  });

  it("TEST K — an already-stored credential with a hidden formatting character is normalized on read", async () => {
    const provider = await startProvider([PROVIDER_REPLY]);
    try {
      const backend = newBackend();
      const { client, agentId } = await createAgent(backend, ALICE, {
        name: "Legacy stored key agent",
        tools: [{ toolId: "http_api", toolName: "HTTP API" }],
        mode: "read-create",
      });

      // An older release stored the formatted value: the read path must handle it.
      const cipher = await encryptSecret("sk-proj-AbC123\u200Bxyz");
      await backend.run(async (ctx) => {
        await ctx.db.insert("settings", {
          userId: "user_alice",
          llmProvider: "openai-compatible",
          llmBaseUrl: provider.baseUrl,
          llmModel: "gpt-4o-mini",
          llmMode: "live",
        } as never);
        await ctx.db.insert("secrets", {
          userId: "user_alice",
          name: "llm.apiKey",
          valueCipher: cipher,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as never);
      });

      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Say ok.",
      });
      expect(result.status).toBe("completed");
      expect(provider.requests[0]?.authorization).toBe(`Bearer ${CLEAN_KEY}`);
    } finally {
      await provider.close();
    }
  });

  it("TEST L — a provider 401 still maps to LLM_AUTH (not to a key-format error)", async () => {
    await expect(
      chatCompletion(liveConfig(CLEAN_KEY), MESSAGES, undefined, transport(() => jsonReply({ error: "bad key" }, 401))),
    ).rejects.toMatchObject({ code: "LLM_AUTH" });
  });

  it("TEST M — a provider 429 still maps to LLM_RATE_LIMIT", async () => {
    await expect(
      chatCompletion(liveConfig(CLEAN_KEY), MESSAGES, undefined, transport(() => jsonReply({ error: "slow down" }, 429))),
    ).rejects.toMatchObject({ code: "LLM_RATE_LIMIT" });
  });

  it("maps a raw header-validation exception to LLM_KEY_INVALID_FORMAT (never the Node text)", async () => {
    const raw = Object.assign(
      new TypeError('Invalid character in header content ["Authorization"]'),
      { code: "ERR_INVALID_CHAR" },
    );
    const error = await chatCompletion(
      liveConfig(CLEAN_KEY),
      MESSAGES,
      undefined,
      transport(() => {
        throw raw;
      }),
    )
      .then(() => null)
      .catch((err: Error) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe(LLM_KEY_INVALID_FORMAT);
    expect(String(error?.message)).toBe(`${LLM_KEY_INVALID_FORMAT}:${API_KEY_FORMAT_MESSAGE}`);
    expect(String(error?.message)).not.toMatch(/invalid character in header content/i);
    expect(String(error?.message)).not.toContain("Authorization");
  });

  it("catalogues LLM_KEY_INVALID_FORMAT with the safe message (401/429 mappings unchanged)", () => {
    // The canonical catalog knows the code, so the UI renders an explicit title
    // and the right next action instead of a generic execution error.
    expect(AGENT_ERROR_CODES).toContain(LLM_KEY_INVALID_FORMAT);
    const mapped = agentError(new Error(`${LLM_KEY_INVALID_FORMAT}:${API_KEY_FORMAT_MESSAGE}`));
    expect(mapped.code).toBe(LLM_KEY_INVALID_FORMAT);
    expect(mapped.message).toBe(API_KEY_FORMAT_MESSAGE);
    expect(mapped.action).toBe("open-ai-settings");

    // A raw header-validation exception maps to the SAME code and message: the
    // HTTP client text, the header name and any key material are never shown.
    const fromRaw = agentError(
      Object.assign(new TypeError('Invalid character in header content ["Authorization"]'), {
        code: "ERR_INVALID_CHAR",
      }),
    );
    expect(fromRaw.code).toBe(LLM_KEY_INVALID_FORMAT);
    expect(fromRaw.message).toBe(API_KEY_FORMAT_MESSAGE);
    expect(JSON.stringify(fromRaw)).not.toMatch(/Authorization|ERR_INVALID_CHAR|Bearer|sk-/);

    // Existing provider mappings are untouched.
    expect(
      agentError(new Error("LLM_AUTH:Your API key is invalid or missing permissions.")).code,
    ).toBe("LLM_AUTH");
    expect(
      agentError(new Error("LLM_RATE_LIMIT:Rate limit reached on the LLM provider.")).code,
    ).toBe("LLM_RATE_LIMIT");
  });

  it("applies the shared helper at every boundary (UI → save → vault read → transport)", () => {
    const ui = source("../../pages/Settings.tsx");
    expect(ui).toMatch(/normalizeAndValidateApiKey\(apiKey\)/);

    const settings = source("../../convex/settings.ts");
    expect(settings).toMatch(/normalizeAndValidateApiKey\(raw\)/);
    expect(settings).toMatch(/normalizeApiKey\(legacyRaw\)/);

    const llmConfig = source("../../convex/llmConfig.ts");
    expect(llmConfig).toMatch(/normalizeApiKey\(settings\?\.llmApiKey/);
    expect(llmConfig).toMatch(/normalizeApiKey\(env\.LLM_API_KEY/);

    const llm = source("../../convex/llm.ts");
    expect(llm).toMatch(/normalizeAndValidateApiKey\(config\.apiKey\)/);
    expect(llm).toMatch(/isHeaderValidationError/);
  });
});
