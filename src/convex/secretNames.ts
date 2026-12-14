/**
 * Canonical names of the secrets AgentAIer persists for a user.
 *
 * Secrets live in ONE place (`secrets` table) and are ALWAYS stored encrypted
 * (`valueCipher`): the name identifies the secret, never its value. Keeping the
 * names in a module without any crypto import lets both the default runtime
 * (queries/mutations that only check presence) and the Node actions (which
 * encrypt/decrypt) agree on them.
 */
export const SECRET_LLM_API_KEY = "llm.apiKey";
export const SECRET_NOTIFICATION_WEBHOOK = "notifications.approvalWebhook";

export const KNOWN_SECRET_NAMES = [
  SECRET_LLM_API_KEY,
  SECRET_NOTIFICATION_WEBHOOK,
] as const;

export type KnownSecretName = (typeof KNOWN_SECRET_NAMES)[number];
