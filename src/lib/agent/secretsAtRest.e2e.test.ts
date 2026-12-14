/// <reference types="vite/client" />

/**
 * AgentAIer — P0.6: LLM / integration secrets encrypted at rest.
 *
 * What this proves, against the real backend:
 *   • the plaintext key is ABSENT from the database — the row holds AES-256-GCM
 *     ciphertext and nothing else;
 *   • the runtime can still use it, and the provider really receives it;
 *   • the plaintext is absent from logs, errors and exported .agentai packages;
 *   • the secret is readable ONLY by its owner (user A cannot obtain user B's);
 *   • a missing deployment key FAILS CLOSED instead of storing anything;
 *   • a legacy plaintext row is migrated and removed.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ALICE,
  BOB,
  clearLlmEnv,
  createAgent,
  newBackend,
  startProvider,
  startServer,
  withEnv,
  type Backend,
} from "./harness";
import { api, internal } from "../../convex/_generated/api";
import { scanPackageForSecrets, parseAgentPackage } from "./portable";

const restoreEnv = clearLlmEnv();
const savedLlmPrivate = process.env.AGENT_LLM_ALLOW_PRIVATE;
beforeAll(() => {
  // The scripted Live provider is a loopback server, so the LLM address guard is
  // opened explicitly. The HTTP TOOL stays deny-by-default here — this suite is
  // about credentials at rest, and the SSRF suite owns the guard's own proof.
  process.env.AGENT_LLM_ALLOW_PRIVATE = "1";
  delete process.env.AGENT_HTTP_ALLOW_PRIVATE;
  delete process.env.AGENT_HTTP_ALLOWLIST;
});
afterAll(() => {
  if (savedLlmPrivate === undefined) delete process.env.AGENT_LLM_ALLOW_PRIVATE;
  else process.env.AGENT_LLM_ALLOW_PRIVATE = savedLlmPrivate;
  restoreEnv();
});

const ALICE_KEY = "sk-alice-secret-9d41f7b2";
const BOB_KEY = "sk-bob-secret-2a88c015";

/** Every row of every table the owner's secret could hide in, as text. */
async function databaseDump(backend: Backend, tables: string[]): Promise<string> {
  return await backend.run(async (ctx) => {
    const parts: string[] = [];
    for (const table of tables) {
      const rows = await ctx.db.query(table as never).collect();
      parts.push(JSON.stringify(rows));
    }
    return parts.join("\n");
  });
}

async function liveAgent(backend: Backend, name: string) {
  const { client, agentId } = await createAgent(backend, ALICE, {
    name,
    tools: [{ toolId: "http_api", toolName: "HTTP API" }],
    mode: "read-create",
  });
  return { client, agentId };
}

describe("P0.6 — secrets encrypted at rest", () => {
  it("stores the LLM key as ciphertext: no plaintext anywhere in the database", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);

    await client.mutation(api.settings.save, {
      llmProvider: "openai",
      llmModel: "gpt-4o-mini",
      llmApiKey: ALICE_KEY,
      llmMode: "live",
    });

    const dump = await databaseDump(backend, ["settings", "secrets", "executions"]);
    expect(dump).not.toContain(ALICE_KEY);
    expect(dump).not.toContain(ALICE_KEY.slice(3, 20));

    const rows = (await backend.run(async (ctx) => ctx.db.query("secrets").collect())) as Array<{
      name: string;
      valueCipher: string;
      userId: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("llm.apiKey");
    expect(rows[0].valueCipher.startsWith("v1.")).toBe(true);
    // v1.<iv>.<tag>.<ciphertext>
    expect(rows[0].valueCipher.split(".")).toHaveLength(4);

    // The public view reports presence only.
    const view = await client.query(api.settings.get, {});
    expect(view?.hasApiKey).toBe(true);
    expect(JSON.stringify(view)).not.toContain(ALICE_KEY);

    // The owner-facing inventory never exposes a value either.
    const inventory = await client.query(api.secretStore.list, {});
    expect(inventory).toHaveLength(1);
    expect(JSON.stringify(inventory)).not.toContain("valueCipher");
    expect(JSON.stringify(inventory)).not.toContain(ALICE_KEY);
  });

  it("hands the decrypted key to the runtime and to nobody else in the trace", async () => {
    const provider = await startProvider([JSON.stringify({ reasoning: "Answer", finalOutput: "Done." })]);
    const backend = newBackend();
    const { client, agentId } = await liveAgent(backend, "Encrypted Key Runner");
    await client.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: provider.baseUrl,
      llmModel: "gpt-4o-mini",
      llmApiKey: ALICE_KEY,
      llmMode: "live",
    });

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the thing.",
      });
      expect(result.status).toBe("completed");

      // The provider really received the stored credential...
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests[0].authorization).toBe(`Bearer ${ALICE_KEY}`);

      // ...while the persisted run never carries it.
      const execution = await client.query(api.executions.get, {
        executionId: result.executionId,
      });
      const trace = JSON.stringify(execution);
      expect(trace).not.toContain(ALICE_KEY);
      expect(trace).not.toContain("Bearer ");
      const dump = await databaseDump(backend, ["settings", "secrets", "executions", "executionSteps"]);
      expect(dump).not.toContain(`Bearer ${ALICE_KEY}`);
    } finally {
      await provider.close();
    }
  });

  it("keeps the plaintext out of errors and never logs in the secret paths", async () => {
    // A provider that rejects the credential: the surfaced error must be coded
    // and must not echo the key.
    const provider = await startServer((_req, res) => {
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
    });
    const backend = newBackend();
    const { client, agentId } = await liveAgent(backend, "Rejected Key Runner");
    await client.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: `${provider.origin}/v1`,
      llmModel: "gpt-4o-mini",
      llmApiKey: ALICE_KEY,
      llmMode: "live",
    });

    try {
      let thrown = "";
      try {
        await client.action(api.runtime.executeAgent, { agentId, input: "Do the thing." });
      } catch (err) {
        thrown = err instanceof Error ? err.message : String(err);
      }
      expect(thrown).toContain("LLM_AUTH");
      expect(thrown).not.toContain(ALICE_KEY);

      const executions = await client.query(api.executions.listByUser, {});
      const serialized = JSON.stringify(executions);
      expect(serialized).not.toContain(ALICE_KEY);
      expect(serialized).not.toContain("Bearer");
    } finally {
      await provider.close();
    }

    // Static check: the modules that ever hold a plaintext credential contain no
    // logging call at all, so a credential cannot reach a log line by accident.
    const root = process.cwd();
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "_generated") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts")) files.push(full);
      }
    };
    walk(join(root, "src", "convex"));
    expect(statSync(join(root, "src", "convex")).isDirectory()).toBe(true);
    const logging = files.filter((file) => /console\.(log|info|warn|error|debug)/.test(readFileSync(file, "utf8")));
    expect(logging.map((f) => f.replace(root + "/", ""))).toEqual([]);
  });

  it("never exports a secret: not the plaintext, not the ciphertext", async () => {
    const backend = newBackend();
    const { client, agentId } = await liveAgent(backend, "Exporting Agent");
    await client.mutation(api.settings.save, {
      llmProvider: "openai",
      llmModel: "gpt-4o-mini",
      llmApiKey: ALICE_KEY,
      llmMode: "live",
    });
    await client.action(api.settings.setNotificationTarget, {
      webhookUrl: "https://hooks.example.test/agentai?token=HOOK_TOKEN_5512",
    });

    const pkg = await client.action(api.agentPackages.build, { agentId, version: 1 });
    expect(pkg.content).not.toContain(ALICE_KEY);
    expect(pkg.content).not.toContain("HOOK_TOKEN_5512");
    // No ciphertext either: the vault never reaches an exported package.
    const storedSecrets = (await backend.run(async (ctx) =>
      ctx.db.query("secrets").collect(),
    )) as Array<{ valueCipher: string }>;
    expect(storedSecrets).toHaveLength(2);
    for (const row of storedSecrets) expect(pkg.content).not.toContain(row.valueCipher);

    const parsed = parseAgentPackage(pkg.content);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(scanPackageForSecrets(parsed.pkg)).toEqual([]);

    // The env template carries NAMES with empty values only.
    const parsedTemplate = parseAgentPackage(pkg.content);
    expect(parsedTemplate.ok).toBe(true);
    if (parsedTemplate.ok) {
      const template = parsedTemplate.pkg.files["config/.env.example"];
      expect(template).toContain("LLM_API_KEY=");
      const assignments = template
        .split("\n")
        .map((line) => /^([A-Z0-9_]+)=(.*)$/.exec(line.trim()))
        .filter((match): match is RegExpExecArray => !!match);
      expect(assignments.length).toBeGreaterThan(0);
      for (const assignment of assignments) expect(assignment[2].trim()).toBe("");
    }
  });

  it("fails closed when the deployment encryption key is missing", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);

    await withEnv({ AGENTAIER_ENCRYPTION_KEY: undefined }, async () => {
      await expect(
        client.mutation(api.settings.save, {
          llmProvider: "openai",
          llmApiKey: ALICE_KEY,
          llmMode: "live",
        }),
      ).rejects.toThrow(/SECRET_KEY_NOT_CONFIGURED/);

      // Nothing was stored in the clear.
      const dump = await databaseDump(backend, ["settings", "secrets"]);
      expect(dump).not.toContain(ALICE_KEY);
      const rows = (await backend.run(async (ctx) => ctx.db.query("secrets").collect())) as unknown[];
      expect(rows).toHaveLength(0);
    });

    // A key that is too short is refused as well (no weak derivation).
    await withEnv({ AGENTAIER_ENCRYPTION_KEY: "short" }, async () => {
      await expect(
        client.mutation(api.settings.save, {
          llmProvider: "openai",
          llmApiKey: ALICE_KEY,
          llmMode: "live",
        }),
      ).rejects.toThrow(/SECRET_KEY_WEAK/);
    });
  });

  it("keeps user A and user B secrets separate and unreadable across accounts", async () => {
    const aliceProvider = await startProvider([
      JSON.stringify({ reasoning: "Answer", finalOutput: "Alice ran." }),
    ]);
    const bobProvider = await startProvider([
      JSON.stringify({ reasoning: "Answer", finalOutput: "Bob ran." }),
    ]);
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const bob = backend.withIdentity(BOB);

    const { client: aliceClient, agentId: aliceAgent } = await createAgent(backend, ALICE, {
      name: "Alice Agent",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    const bobCreated = await createAgent(backend, BOB, {
      name: "Bob Agent",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    const bobClient = bobCreated.client;
    const bobAgent = bobCreated.agentId;

    await alice.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: aliceProvider.baseUrl,
      llmApiKey: ALICE_KEY,
      llmMode: "live",
    });
    await bob.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: bobProvider.baseUrl,
      llmApiKey: BOB_KEY,
      llmMode: "live",
    });

    try {
      const aliceRun = await aliceClient.action(api.runtime.executeAgent, {
        agentId: aliceAgent,
        input: "Alice's task.",
      });
      const bobRun = await bobClient.action(api.runtime.executeAgent, {
        agentId: bobAgent,
        input: "Bob's task.",
      });

      // Each runtime used its own owner's key, and only that key.
      expect(aliceRun.status).toBe("completed");
      expect(bobRun.status).toBe("completed");
      expect(aliceProvider.requests.map((r) => r.authorization)).toEqual([`Bearer ${ALICE_KEY}`]);
      expect(bobProvider.requests.map((r) => r.authorization)).toEqual([`Bearer ${BOB_KEY}`]);

      // Neither owner can see the other's record: the vault is owner-scoped.
      const aliceView = await alice.query(api.settings.get, {});
      const bobView = await bob.query(api.settings.get, {});
      expect(aliceView?.hasApiKey).toBe(true);
      expect(bobView?.hasApiKey).toBe(true);
      expect(await bob.query(api.secretStore.list, {})).toHaveLength(1);

      const rows = (await backend.run(async (ctx) => ctx.db.query("secrets").collect())) as Array<{
        userId: string;
        valueCipher: string;
      }>;
      expect(rows).toHaveLength(2);
      const aliceRow = rows.find((r) => r.userId.includes("alice"))!;
      const bobRow = rows.find((r) => r.userId.includes("bob"))!;
      expect(aliceRow.valueCipher).not.toBe(bobRow.valueCipher);

      // Clearing one owner's credential leaves the other's intact.
      await alice.mutation(api.settings.clearApiKey, {});
      expect(await alice.query(api.settings.get, {})).toHaveProperty("hasApiKey", false);
      expect((await bob.query(api.settings.get, {}))?.hasApiKey).toBe(true);

      // Only the internal gateway can read a ciphertext row, and only for the
      // owner it was asked about.
      const forBob = await backend.query(internal.secretStore.readForOwner, {
        userId: bobRow.userId,
        name: "llm.apiKey",
      });
      expect(forBob?.valueCipher).toBe(bobRow.valueCipher);
    } finally {
      await aliceProvider.close();
      await bobProvider.close();
    }
  });

  it("migrates a legacy plaintext credential and removes it from the row", async () => {
    const provider = await startProvider([
      JSON.stringify({ reasoning: "Answer", finalOutput: "Migrated run." }),
    ]);
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Legacy Agent",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });

    const legacyKey = "sk-legacy-plaintext-4b91";
    // A pre-vault row: the credential sat in the settings document in the clear.
    await backend.run(async (ctx) => {
      await ctx.db.insert("settings", {
        userId: "user_alice",
        llmProvider: "openai-compatible",
        llmBaseUrl: provider.baseUrl,
        llmModel: "gpt-4o-mini",
        llmMode: "live",
        llmApiKey: legacyKey,
      } as never);
    });
    expect(await databaseDump(backend, ["settings"])).toContain(legacyKey);

    // Saving again (without re-typing the key) migrates it.
    await client.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: provider.baseUrl,
      llmModel: "gpt-4o-mini",
      llmMode: "live",
    });

    const dump = await databaseDump(backend, ["settings", "secrets"]);
    expect(dump).not.toContain(legacyKey);
    const rows = (await backend.run(async (ctx) => ctx.db.query("secrets").collect())) as Array<{
      valueCipher: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].valueCipher.startsWith("v1.")).toBe(true);

    try {
      // The migrated value still works for a real run.
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Run with the migrated credential.",
      });
      expect(result.status).toBe("completed");
      expect(provider.requests[0].authorization).toBe(`Bearer ${legacyKey}`);
      expect(JSON.stringify(provider.requests[0].messages)).not.toContain(legacyKey);
    } finally {
      await provider.close();
    }
  });

  it("refuses to read a value that is not vault ciphertext", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Tampered Agent",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });

    // A hand-written row that pretends to be a stored secret.
    await backend.run(async (ctx) => {
      await ctx.db.insert("secrets", {
        userId: "user_alice",
        name: "llm.apiKey",
        valueCipher: "plain-text-was-never-encrypted",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as never);
      await ctx.db.insert("settings", {
        userId: "user_alice",
        llmMode: "live",
      } as never);
    });

    await expect(
      client.action(api.runtime.executeAgent, { agentId, input: "Do the thing." }),
    ).rejects.toThrow(/SECRET_NOT_ENCRYPTED/);
  });
});
