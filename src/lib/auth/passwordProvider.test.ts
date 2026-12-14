import { describe, expect, it } from "vitest";
import { passwordProvider } from "../../convex/auth/passwordProvider";
import { passwordResetEmail, passwordVerifyEmail } from "../../convex/auth/passwordEmails";
import { emailOtp } from "../../convex/auth/emailOtp";

/**
 * The registered authentication configuration.
 *
 * `@convex-dev/auth` keeps the configuration a provider was declared with under
 * `.options`, and materializes `{ ...provider, ...provider.options }` when the
 * deployment is built (`provider_utils.ts` → `providerDefaults`, which merges
 * `provider.options` into the provider). Both shapes are asserted here, so the
 * test pins what the application actually registers rather than a paraphrase.
 */

/** The merge the library performs at registration time. */
function materialize(provider: unknown): Record<string, unknown> {
  const raw = provider as { options?: Record<string, unknown> };
  return { ...raw, ...(raw.options ?? {}) };
}

/** The configuration object the library merges into the provider. */
type ProviderOptions = {
  id?: string;
  maxAge?: number;
  crypto?: {
    hashSecret: (password: string) => Promise<string>;
    verifySecret: (password: string, hash: string) => Promise<boolean>;
  };
  profile?: (params: Record<string, unknown>, ctx: unknown) => Record<string, unknown>;
  extraProviders?: Array<{ options?: ProviderOptions }>;
  generateVerificationToken?: () => Promise<string> | string;
};

function optionsOf(provider: unknown): ProviderOptions {
  return (provider as { options?: ProviderOptions }).options ?? {};
}

const passwordOptions = optionsOf(passwordProvider);

describe("password provider configuration", () => {
  it("registers under the id the sign-in form calls", () => {
    // The client calls signIn("password", …); this is the id that must survive
    // materialization.
    expect(passwordOptions.id).toBe("password");
    expect(materialize(passwordProvider).id).toBe("password");
    expect(materialize(passwordProvider).type).toBe("credentials");
  });

  it("is a credentials provider (never anonymous, never a guest path)", () => {
    expect(passwordProvider.type).toBe("credentials");
    expect(materialize(passwordProvider).type).not.toBe("anonymous");
  });

  it("hashes with a salted, slow hash and never stores the plaintext", async () => {
    const password = "correct horse battery staple";
    const { hashSecret } = passwordOptions.crypto!;

    const first = await hashSecret(password);
    const second = await hashSecret(password);

    expect(first).not.toBe(password);
    expect(first).not.toContain(password);
    expect(first.length).toBeGreaterThan(20);
    // Salted: the same password never produces the same hash twice.
    expect(first).not.toBe(second);
    // Not a bare unsalted digest of the input.
    expect(first).not.toMatch(/^[a-f0-9]{32}$/);
  });

  it("verifies the right password and rejects a wrong one", async () => {
    const { hashSecret, verifySecret } = passwordOptions.crypto!;
    const hash = await hashSecret("a-long-enough-password");
    await expect(verifySecret("a-long-enough-password", hash)).resolves.toBe(true);
    await expect(verifySecret("a-long-enough-passwerd", hash)).resolves.toBe(false);
    await expect(verifySecret("", hash)).resolves.toBe(false);
  });

  it("requires an explicit flow, so no request can slip through unhandled", async () => {
    const authorize = materialize(passwordProvider).authorize as (
      params: Record<string, unknown>,
      ctx: unknown,
    ) => Promise<unknown>;
    await expect(authorize({ email: "ada@example.com", password: "x" }, {})).rejects.toThrow(
      /flow/,
    );
  });

  it("persists the sign-up name and keeps the email as the account id", () => {
    const profile = passwordOptions.profile;
    expect(profile?.({ email: "ada@example.com", name: "  Ada Lovelace  " }, {})).toEqual({
      email: "ada@example.com",
      name: "Ada Lovelace",
    });
    // A blank name is omitted rather than written as an empty string.
    expect(profile?.({ email: "ada@example.com", name: "   " }, {})).toEqual({
      email: "ada@example.com",
    });
  });

  it("wires both the verification and the recovery email flows", () => {
    const ids = (passwordOptions.extraProviders ?? [])
      .filter(Boolean)
      .map((provider) => provider.options?.id);
    const verifyId = optionsOf(passwordVerifyEmail).id;
    const resetId = optionsOf(passwordResetEmail).id;
    expect(ids).toContain(verifyId);
    expect(ids).toContain(resetId);
    expect(verifyId).not.toBe(resetId);
  });
});

describe("verification code emails", () => {
  it("uses a 15-minute window and generates short numeric codes", async () => {
    for (const provider of [passwordVerifyEmail, passwordResetEmail, emailOtp]) {
      const options = optionsOf(provider);
      expect(options.maxAge).toBe(60 * 15);
      const token = await options.generateVerificationToken?.();
      expect(typeof token).toBe("string");
      expect(String(token)).toMatch(/^[0-9]{6}$/);
    }
  });

  it("keeps the OTP provider registered for identities created before passwords", () => {
    // The id the client uses for the fallback path.
    expect(optionsOf(emailOtp).id).toBe("email-otp");
    expect(materialize(emailOtp).id).toBe("email-otp");
    expect(emailOtp.type).toBe("email");
    expect(typeof emailOtp.sendVerificationRequest).toBe("function");
    expect(typeof materialize(emailOtp).sendVerificationRequest).toBe("function");
  });

  it("reads the sender credential from the environment, never from source", async () => {
    const { readFileSync } = await import("node:fs");
    const send = readFileSync(
      new URL("../../convex/auth/sendAuthEmail.ts", import.meta.url),
      "utf8",
    );
    // Exactly one place reads the key, and it reads it from the environment.
    expect(send).toContain("process.env.VLY_EMAIL_API_KEY");

    const others = [
      "../../convex/auth/emailOtp.ts",
      "../../convex/auth/passwordEmails.ts",
      "../../convex/auth/passwordProvider.ts",
      "../../convex/auth.ts",
    ] as const;
    for (const file of others) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source, file).not.toContain("process.env.VLY_EMAIL_API_KEY");
      // No literal key material next to the auth header anywhere in the module.
      expect(source, file).not.toMatch(/x-api-key["']?\s*[:,]?\s*["'][A-Za-z0-9_-]{12,}/);
    }
  });
});
