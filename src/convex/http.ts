import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api } from "./_generated/api";
import { auth } from "./auth";
import { bearerToken } from "../lib/agent/apiKey";
import type { Id } from "./_generated/dataModel";

/** Route parameters are validated by the engine; here they are just cast. */
function deploymentIdFrom(value: string): Id<"deployments"> {
  return value as unknown as Id<"deployments">;
}

function executionIdFrom(value: string): Id<"executions"> {
  return value as unknown as Id<"executions">;
}

/**
 * Public HTTP surface of the deployment API.
 *
 * These routes are thin adapters: they parse the request, call the real action
 * (`api.publicApi.*`) and serialize the answer. All authentication, validation
 * and execution happens in the engine — there is no second execution engine, no
 * separate tool resolution and no bypass of approvals.
 *
 *   POST /v1/deployments/{deploymentId}/run
 *   GET  /v1/executions/{executionId}
 *   POST /v1/webhooks/{deploymentId}
 */

const http = httpRouter();

auth.addHttpRoutes(http);

const JSON_HEADERS = {
  "content-type": "application/json",
  "cache-control": "no-store",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

const KNOWN_CODES = [
  "API_KEY_INVALID",
  "API_KEY_REVOKED",
  "API_KEY_SCOPE_INVALID",
  "DEPLOYMENT_NOT_FOUND",
  "DEPLOYMENT_DISABLED",
  "EXECUTION_NOT_FOUND",
  "INPUT_REQUIRED",
  "MAX_ITERATIONS",
  "SCHEDULER_INVALID_SCHEDULE",
  "AUTH_REQUIRED",
  "NOT_FOUND",
  "LLM_NOT_CONFIGURED",
  "LLM_AUTH",
  "LLM_KEY_INVALID_FORMAT",
  "SPEC_INVALID",
  "TOOL_NOT_FOUND",
  "TOOL_NOT_ENABLED",
  "TOOL_NOT_CONFIGURED",
  "TOOL_EXECUTION_FAILED",
  "PACKAGE_INVALID",
  "RATE_LIMIT_EXCEEDED",
] as const;

const STATUS_BY_CODE: Record<string, number> = {
  API_KEY_INVALID: 401,
  API_KEY_REVOKED: 401,
  API_KEY_SCOPE_INVALID: 403,
  DEPLOYMENT_NOT_FOUND: 404,
  DEPLOYMENT_DISABLED: 409,
  EXECUTION_NOT_FOUND: 404,
  INPUT_REQUIRED: 400,
  MAX_ITERATIONS: 422,
  SCHEDULER_INVALID_SCHEDULE: 422,
  AUTH_REQUIRED: 401,
  LLM_KEY_INVALID_FORMAT: 400,
  RATE_LIMIT_EXCEEDED: 429,
  NOT_FOUND: 404,
};

/** Map an engine error to a stable HTTP response (no secrets, no stack traces). */
function failure(error: unknown): Response {
  const raw = error instanceof Error ? error.message : String(error);
  // A malformed Convex id can never resolve to a record: report the resource's
  // not-found code (404) instead of leaking a validator error as a 500.
  const badId = raw.match(/Expected ID for table "([a-z]+)"/);
  if (badId) {
    const code =
      badId[1] === "executions"
        ? "EXECUTION_NOT_FOUND"
        : badId[1] === "deployments"
          ? "DEPLOYMENT_NOT_FOUND"
          : "NOT_FOUND";
    return json({ error: { code, message: "Not found." } }, 404);
  }
  const code = KNOWN_CODES.find((c) => raw.includes(c)) ?? "API_ERROR";
  const message = raw
    .replace(/\[CONVEX[^\]]*\]/g, "")
    .replace(/Request ID: [^\s]+/g, "")
    .replace(/Server Error\s*/g, "")
    .replace(/Uncaught Error:\s*/g, "")
    .replace(/^[\s\S]*?([A-Z][A-Z_]{3,}:)/, "$1")
    .replace(/^[A-Z_]+:\s*/, "")
    .trim();
  return json({ error: { code, message: message.slice(0, 500) } }, STATUS_BY_CODE[code] ?? 500);
}

/** Last path segment (the deployment / execution id). */
function lastSegment(url: string): string {
  const pathname = new URL(url).pathname.replace(/\/+$/, "");
  return pathname.split("/").pop() ?? "";
}

/**
 * First path segment after a route prefix.
 *
 * `POST /v1/deployments/{deploymentId}/run` carries the id in the middle of the
 * path (the last segment is the verb), so the run route cannot use the last
 * segment. A trailing sub-path (`/run`) or a trailing slash is ignored.
 */
function segmentAfterPrefix(url: string, prefix: string): string {
  const pathname = new URL(url).pathname;
  const rest = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : "";
  return rest.replace(/\/+$/, "").split("/")[0] ?? "";
}

const MAX_BODY_BYTES = 256 * 1024;

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new Error("INPUT_REQUIRED:Request body is too large (max 256 KB).");
  }
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("INPUT_REQUIRED:The request body must be valid JSON.");
  }
}

function requireApiKey(request: Request): string {
  const token = bearerToken(request.headers.get("authorization"));
  if (!token) {
    throw new Error(
      "API_KEY_INVALID:Missing credentials. Send `Authorization: Bearer <API_KEY>`.",
    );
  }
  return token;
}

/** POST /v1/deployments/{deploymentId}/run */
http.route({
  pathPrefix: "/v1/deployments/",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const deploymentId = segmentAfterPrefix(request.url, "/v1/deployments/");
      if (!deploymentId) throw new Error("DEPLOYMENT_NOT_FOUND:A deployment id is required.");
      const body = (await readJson(request)) as { input?: unknown; metadata?: unknown };
      if (body.input === undefined) {
        throw new Error("INPUT_REQUIRED:Provide an `input` (text or `{ message: … }`).");
      }
      const result = await ctx.runAction(api.publicApi.run, {
        apiKey: requireApiKey(request),
        deploymentId: deploymentIdFrom(deploymentId),
        input: body.input,
        metadata: body.metadata,
      });
      // 200 with the execution result: failures are reported in `status`/`error`
      // exactly as the API contract specifies.
      return json(result);
    } catch (error) {
      return failure(error);
    }
  }),
});

/** POST /v1/webhooks/{deploymentId} — same runtime, approvals preserved. */
http.route({
  pathPrefix: "/v1/webhooks/",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const deploymentId = lastSegment(request.url);
      if (!deploymentId) throw new Error("DEPLOYMENT_NOT_FOUND:A deployment id is required.");
      const payload = await readJson(request);
      const result = await ctx.runAction(api.publicApi.webhook, {
        apiKey: requireApiKey(request),
        deploymentId: deploymentIdFrom(deploymentId),
        payload,
      });
      return json(
        {
          executionId: result.executionId,
          deploymentId: result.deploymentId,
          status: result.status,
          mode: result.mode,
          output: result.output,
          error: result.error,
          statusUrl: `/v1/executions/${String(result.executionId ?? "")}`,
        },
        202,
      );
    } catch (error) {
      return failure(error);
    }
  }),
});

/** GET /v1/executions/{executionId} */
http.route({
  pathPrefix: "/v1/executions/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    try {
      const executionId = lastSegment(request.url);
      if (!executionId) throw new Error("EXECUTION_NOT_FOUND:An execution id is required.");
      const result = await ctx.runAction(api.publicApi.executionStatus, {
        apiKey: requireApiKey(request),
        executionId: executionIdFrom(executionId),
      });
      return json(result);
    } catch (error) {
      return failure(error);
    }
  }),
});

/** GET /v1/executions?executionId=… — same contract, query-parameter form. */
http.route({
  path: "/v1/executions",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    try {
      const executionId = new URL(request.url).searchParams.get("executionId") ?? "";
      if (!executionId) throw new Error("EXECUTION_NOT_FOUND:An execution id is required.");
      const result = await ctx.runAction(api.publicApi.executionStatus, {
        apiKey: requireApiKey(request),
        executionId: executionIdFrom(executionId),
      });
      return json(result);
    } catch (error) {
      return failure(error);
    }
  }),
});

/** GET /v1/health — unauthenticated liveness probe (no data exposed). */
http.route({
  path: "/v1/health",
  method: "GET",
  handler: httpAction(async () =>
    json({ ok: true, runtime: "agentai-runtime", contractVersion: "1.0" }),
  ),
});

export default http;
