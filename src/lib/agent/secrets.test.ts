import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Credential exposure guards.
 *
 * Goal: prove that no real credential is committed in the source tree, that the
 * OTP sender reads its key from the server environment only, and that nothing
 * resembling key material reaches the client bundle.
 *
 * Patterns are assembled from fragments so this file can never itself contain a
 * literal credential-looking string.
 */
const CREDENTIAL_PATTERNS: { label: string; re: RegExp }[] = [
  { label: "freebuff-email-sender-key", re: new RegExp("fb_" + "email" + "_[A-Za-z0-9]{12,}") },
  { label: "provider-api-key", re: new RegExp("s" + "k-[A-Za-z0-9_-]{24,}") },
  { label: "chat-platform-token", re: new RegExp("xox" + "[baprs]-[A-Za-z0-9-]{10,}") },
  { label: "private-key-block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "hardcoded-api-key-header", re: /x-api-key"\s*:\s*"[^"$]{8,}"/ },
  { label: "bearer-jwt", re: /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/ },
];

const root = process.cwd();
const SOURCE_FILE = /\.(ts|tsx|js|jsx|json|css|html|svg|md|webmanifest)$/;

/** Recursively collect scannable files, skipping generated code and tests. */
function walk(dir: string, { skipTests = false } = {}): string[] {
  if (!existsSync(dir)) return [];
  if (!statSync(dir).isDirectory()) return SOURCE_FILE.test(dir) ? [dir] : [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "_generated" || entry.name.startsWith(".")) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full, { skipTests }));
      continue;
    }
    if (!SOURCE_FILE.test(entry.name)) continue;
    if (skipTests && /\.test\.tsx?$/.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

/** Label + path of every credential-shaped match; never includes the value. */
function scan(paths: string[]): string[] {
  const hits: string[] = [];
  for (const file of paths) {
    const content = readFileSync(file, "utf8");
    for (const { label, re } of CREDENTIAL_PATTERNS) {
      if (re.test(content)) hits.push(`${label} in ${file.replace(root + "/", "")}`);
    }
  }
  return hits;
}

const serverSources = walk(join(root, "src", "convex"), { skipTests: true });
const clientSources = [
  ...walk(join(root, "src", "pages")),
  ...walk(join(root, "src", "components")),
  ...walk(join(root, "src", "lib"), { skipTests: true }),
  ...walk(join(root, "src", "hooks")),
  ...walk(join(root, "index.html")),
  ...walk(join(root, "public")),
];

describe("credential exposure", () => {
  it("commits no credential material in the source tree", () => {
    expect(scan([...serverSources, ...clientSources])).toEqual([]);
  });

  it("never ships credential material to the client bundle", () => {
    const dist = join(root, "dist");
    if (!existsSync(dist)) return; // nothing built in this run
    expect(scan(walk(dist))).toEqual([]);
  });

  it("keeps the auth sender credential in the server environment only", () => {
    // One shared transport now serves every auth email (sign-in code, email
    // verification, password reset); it is the only place that reads the key.
    const senderPath = join(root, "src", "convex", "auth", "sendAuthEmail.ts");
    const source = readFileSync(senderPath, "utf8");
    // Read from the deployment environment at call time...
    expect(source).toContain("process.env.VLY_EMAIL_API_KEY");
    // ...never a quoted header value, and never logged.
    expect(source).not.toMatch(/x-api-key"\s*:\s*"/);
    expect(source).not.toMatch(/console\.(log|info|warn|error)/);
    // Sanitized errors: the raw provider error (which serializes request
    // headers, including the key) must not be surfaced.
    expect(source).not.toMatch(/JSON\.stringify\(\s*error\s*\)/);
    expect(scan([senderPath])).toEqual([]);

    // Every flow delegates to that sender and never touches the credential.
    const expectations: Array<[string, RegExp]> = [
      ["emailOtp.ts", /sendAuthEmail/],
      ["passwordEmails.ts", /sendAuthEmail/],
      ["passwordProvider.ts", /verify:\s*passwordVerifyEmail/],
      ["passwordProvider.ts", /reset:\s*passwordResetEmail/],
    ];
    for (const [file, expected] of expectations) {
      const flow = readFileSync(join(root, "src", "convex", "auth", file), "utf8");
      expect(flow, file).not.toContain("process.env.VLY_EMAIL_API_KEY");
      expect(flow, file).toMatch(expected);
    }
  });

  it("references server-only secret env names from Convex code only", () => {
    const leaked = clientSources.filter((file) => {
      const content = readFileSync(file, "utf8");
      return /process\.env\.(VLY_EMAIL_API_KEY|LLM_API_KEY)\b/.test(content);
    });
    expect(leaked.map((f) => f.replace(root + "/", ""))).toEqual([]);
  });

  it("keeps the public settings view free of key material", () => {
    const source = readFileSync(join(root, "src", "convex", "settings.ts"), "utf8");
    const start = source.indexOf("export const get = query(");
    const end = source.indexOf("export const save = mutation(");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const publicView = source.slice(start, end);
    // The public view exposes a boolean only; the key field is never returned.
    expect(publicView).toContain("hasApiKey");
    expect(publicView).not.toMatch(/^\s*llmApiKey\s*:/m);
    // The raw row (which does contain the key) stays an internal function.
    expect(source).toContain("export const getRaw = internalQuery(");
  });
});
