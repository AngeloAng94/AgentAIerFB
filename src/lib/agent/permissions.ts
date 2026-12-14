// ── AgentAIer engine: permission math ────────────────────────────────────────
// Shared by Validation, Tool Dependency Resolution and the Compiler so the
// studio warning and the runtime refusal can never disagree. Pure data only.

// An agent's permission mode is a ceiling: a tool may only run when every scope
// it declares is covered by the mode. Unknown scopes are treated as the most
// restrictive-plus-one (rank 3) so nothing slips through by accident.
export const MODE_RANK: Record<string, number> = {
  "read-only": 0,
  "read-create": 1,
  "read-modify": 2,
  "full-access": 3,
};

export const SCOPE_RANK: Record<string, number> = {
  "read-only": 0,
  read: 0,
  "read-create": 1,
  create: 1,
  "read-modify": 2,
  modify: 2,
  write: 2,
  "full-access": 3,
  delete: 3,
};

/**
 * Deterministic permission check used by BOTH validation and the compiler.
 */
export function isToolAuthorized(
  mode: string | undefined,
  toolPermissions: string[] = [],
): { authorized: boolean; reason?: string } {
  const effectiveMode = mode && MODE_RANK[mode] !== undefined ? mode : "read-only";
  const modeRank = MODE_RANK[effectiveMode];
  const offending = toolPermissions.find((p) => (SCOPE_RANK[p] ?? 3) > modeRank);
  if (!offending) return { authorized: true };
  return {
    authorized: false,
    reason: `tool requires "${offending}" but the agent's permission mode is "${effectiveMode}"`,
  };
}
