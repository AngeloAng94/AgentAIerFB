/**
 * Landing-example → agent-creation prompt flow.
 *
 * The bug this module exists to prevent: a landing example navigated to
 * authentication and the selected prompt was silently dropped, so the user
 * arrived at "Create Agent" with an empty box.
 *
 * The prompt therefore travels in the URL. `returnTo` is already honoured by
 * the auth layer (`RequireAuth` encodes `pathname + search`, and the auth page
 * only accepts same-origin absolute paths), so carrying the prompt as a search
 * parameter survives the sign-in round trip without any client state.
 */

/** Search-parameter namespace used to carry an example prompt into creation. */
export const PROMPT_PARAM = "prompt";

/** The creation surface the examples lead to. */
export const CREATE_AGENT_PATH = "/agent/create";

/** Normalise whitespace and cap the length so a URL cannot be abused. */
export const MAX_PROMPT_LENGTH = 2000;

function normalizePrompt(prompt: string | null | undefined): string {
  if (!prompt) return "";
  return prompt.replace(/\s+/g, " ").trim().slice(0, MAX_PROMPT_LENGTH);
}

/** `/agent/create` (no prompt) or `/agent/create?prompt=...`. */
export function createAgentPath(prompt?: string | null): string {
  const value = normalizePrompt(prompt);
  if (!value) return CREATE_AGENT_PATH;
  return `${CREATE_AGENT_PATH}?${PROMPT_PARAM}=${encodeURIComponent(value)}`;
}

/** Read the carried prompt back out of a `location.search` string. */
export function readPromptParam(search: string): string {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(raw);
  return normalizePrompt(params.get(PROMPT_PARAM));
}

/**
 * Where an example card should send the user.
 *
 *  • already signed in → straight into creation, prompt prefilled;
 *  • signed out → the auth page, with the creation URL (prompt included) as
 *    `returnTo`, so the prompt survives authentication.
 */
export function exampleDestination(
  isAuthenticated: boolean,
  prompt: string,
  opts: { demo?: boolean } = {},
): string {
  const target = createAgentPath(prompt);
  if (isAuthenticated) return withDemoIntent(target, opts.demo === true);
  const returnTo = withDemoIntent(target, opts.demo === true);
  return `/auth?returnTo=${encodeURIComponent(returnTo)}`;
}

/** Preserve the demo intent across the auth round trip (existing behaviour). */
export function withDemoIntent(path: string, demo: boolean): string {
  if (!demo) return path;
  const [base, hash] = path.split("#");
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}demo=1${hash ? `#${hash}` : ""}`;
}

/** Where intro/CTA buttons should send the user, given the auth state. */
export function startDestination(
  isAuthenticated: boolean,
  target = "/dashboard",
  opts: { demo?: boolean } = {},
): string {
  const intended = withDemoIntent(target, opts.demo === true);
  if (isAuthenticated) return intended;
  return `/auth?returnTo=${encodeURIComponent(intended)}`;
}
