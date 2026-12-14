import { describe, expect, it } from "vitest";
import {
  CREATE_AGENT_PATH,
  MAX_PROMPT_LENGTH,
  PROMPT_PARAM,
  createAgentPath,
  exampleDestination,
  readPromptParam,
  startDestination,
  withDemoIntent,
} from "./exampleFlow";

/**
 * Landing example → agent creation.
 *
 * The bug these tests pin: an example card navigated to authentication and the
 * selected prompt was silently dropped. The prompt must survive the auth round
 * trip, whether the visitor is already signed in or not.
 */

const AWS_PROMPT =
  "Every morning, review my AWS costs. Flag anything unusual, look into the likely cause, and send me a short report with the numbers.";

/** Routes that exist in the app router (src/main.tsx). */
const KNOWN_ROUTES = ["/", "/auth", "/dashboard", "/agent/create", "/tools", "/settings"];

/** The redirect the auth page accepts, mirroring its own resolution rule. */
function decodeReturnTo(destination: string): string | null {
  const [, query = ""] = destination.split("?");
  const returnTo = new URLSearchParams(query).get("returnTo");
  if (!returnTo) return null;
  const decoded = decodeURIComponent(returnTo);
  if (!decoded.startsWith("/") || decoded.startsWith("//")) return null;
  return decoded;
}

describe("createAgentPath", () => {
  it("returns the bare creation path when there is no prompt", () => {
    expect(createAgentPath()).toBe(CREATE_AGENT_PATH);
    expect(createAgentPath("")).toBe(CREATE_AGENT_PATH);
    expect(createAgentPath("   ")).toBe(CREATE_AGENT_PATH);
    expect(createAgentPath(null)).toBe(CREATE_AGENT_PATH);
  });

  it("carries the prompt as an encoded search parameter", () => {
    const path = createAgentPath(AWS_PROMPT);
    expect(path.startsWith(`${CREATE_AGENT_PATH}?${PROMPT_PARAM}=`)).toBe(true);
    expect(readPromptParam(path.split("?")[1] ?? "")).toBe(AWS_PROMPT);
  });

  it("survives quotes, unicode, ampersands and newlines", () => {
    const messy = 'Audit "CI" & assets — weekly\n\tcheck ünicode';
    const roundTripped = readPromptParam(createAgentPath(messy).split("?")[1] ?? "");
    // Whitespace is normalised, everything else is preserved exactly.
    expect(roundTripped).toBe('Audit "CI" & assets — weekly check ünicode');
  });

  it("caps an absurdly long prompt instead of building an unusable URL", () => {
    const huge = "a".repeat(MAX_PROMPT_LENGTH * 2);
    expect(readPromptParam(createAgentPath(huge).split("?")[1] ?? "").length).toBe(MAX_PROMPT_LENGTH);
  });

  it("ignores unrelated search parameters", () => {
    expect(readPromptParam("demo=1&tab=signup")).toBe("");
    expect(readPromptParam("?demo=1")).toBe("");
  });
});

describe("exampleDestination", () => {
  it("sends a signed-in user straight into creation with the prompt", () => {
    const destination = exampleDestination(true, AWS_PROMPT);
    expect(destination.startsWith(CREATE_AGENT_PATH)).toBe(true);
    expect(destination).not.toContain("/auth");
    expect(readPromptParam(destination.split("?")[1] ?? "")).toBe(AWS_PROMPT);
  });

  it("sends a signed-out user to auth with the prompt preserved in returnTo", () => {
    const destination = exampleDestination(false, AWS_PROMPT);
    expect(destination.startsWith("/auth?returnTo=")).toBe(true);

    // This is the round trip: RequireAuth encodes pathname+search, the auth page
    // only accepts a same-origin absolute path, and the creation page reads the
    // prompt back out.
    const returnTo = decodeReturnTo(destination);
    expect(returnTo).not.toBeNull();
    expect(returnTo?.startsWith(CREATE_AGENT_PATH)).toBe(true);
    expect(readPromptParam(returnTo?.split("?")[1] ?? "")).toBe(AWS_PROMPT);
  });

  it("never loses the prompt, for every example it is given", () => {
    const prompts = [
      "Watch my AWS costs.",
      "Triage support tickets by urgency.",
      "Audit our ServiceNow CMDB weekly.",
      "Screen résumés against the requirements.",
      "Answer customer questions from our docs.",
      "Compare public sources into a one-page brief.",
      "Check a change against our internal policies.",
      "Report duplicate records in our dataset.",
    ];
    for (const prompt of prompts) {
      for (const authenticated of [true, false]) {
        const destination = exampleDestination(authenticated, prompt);
        const payload = authenticated ? destination : decodeReturnTo(destination) ?? "";
        expect(readPromptParam(payload.split("?")[1] ?? ""), prompt).toBe(prompt);
      }
    }
  });

  it("keeps the demo intent across the auth round trip", () => {
    const destination = exampleDestination(false, AWS_PROMPT, { demo: true });
    const returnTo = decodeReturnTo(destination) ?? "";
    expect(returnTo).toContain("demo=1");
    expect(readPromptParam(returnTo.split("?")[1] ?? "")).toBe(AWS_PROMPT);
    expect(exampleDestination(true, AWS_PROMPT, { demo: true })).toContain("demo=1");
  });
});

describe("CTA destinations", () => {
  it("points an authenticated user at the intended surface", () => {
    expect(startDestination(true)).toBe("/dashboard");
    expect(startDestination(true, "/dashboard", { demo: true })).toBe("/dashboard?demo=1");
  });

  it("points a signed-out user at auth with a usable return path", () => {
    const destination = startDestination(false);
    expect(decodeReturnTo(destination)).toBe("/dashboard");
    expect(decodeReturnTo(startDestination(false, "/agent/create"))).toBe("/agent/create");
  });

  it("only ever targets a route that exists", () => {
    const destinations = [
      startDestination(true),
      startDestination(false),
      startDestination(true, "/agent/create"),
      startDestination(false, "/agent/create"),
      exampleDestination(true, AWS_PROMPT),
      exampleDestination(false, AWS_PROMPT),
      withDemoIntent("/dashboard", true),
    ];
    for (const destination of destinations) {
      expect(destination.startsWith("/")).toBe(true);
      expect(destination.startsWith("//")).toBe(false);
      const path = destination.split("?")[0];
      expect([...KNOWN_ROUTES, CREATE_AGENT_PATH]).toContain(path);
    }
  });
});
