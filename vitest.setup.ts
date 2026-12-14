/**
 * Test environment setup (loaded once per test file).
 *
 * The secret vault derives its AES-256-GCM key from deployment configuration
 * (`AGENTAIER_ENCRYPTION_KEY`) and FAILS CLOSED when it is absent — that is the
 * whole point of the guard, so tests must provide key material explicitly.
 *
 * The value below is a throwaway fixture for the in-process Convex backend. It
 * is not a credential, it exists only in the test process, and it is never used
 * by the application: a real deployment gets its key from the Keys/API keys
 * configuration.
 */
process.env.AGENTAIER_ENCRYPTION_KEY = "vitest-only-vault-key-fixture-2f7a91c4";
