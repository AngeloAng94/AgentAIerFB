import { defineConfig } from "vitest/config";

// Engine tests are plain TypeScript: they exercise the pure AgentAIer engine
// (specification, validation, compiler, knowledge, executors) without the app
// or the Convex runtime, so the Vite app plugins are intentionally not loaded.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Deployment configuration the vault needs (encryption key material); the
    // guard fails closed without it, exactly as in production.
    setupFiles: ["./vitest.setup.ts"],
  },
});
