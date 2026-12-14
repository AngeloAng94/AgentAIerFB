# 04 — Codebase Map

## 1. Directory tree (source-relevant)

```
.
├── index.html                 # title: "AgentAIer — AI Agent Operating System by ANTHERA"
├── package.json               # React 19 / Vite 7 / Convex 1.30 / vitest 5
├── convex.json                # functions: "src/convex/"
├── vitest.config.ts           # node env, src/**/*.test.ts, setup ./vitest.setup.ts
├── vitest.setup.ts            # sets AGENTAIER_ENCRYPTION_KEY for tests
├── eslint.config.js           # tseslint + react-hooks + react-refresh
├── components.json            # shadcn/ui config
├── vite.config.ts             # Vly plugin + React + Tailwind 4
├── main.ts                    # Hono + Deno static server for dist
├── README.md                  # product/verification doc (see discrepancies)
├── integrations.md
├── .env.example
├── public/                    # logo.svg, manifest.webmanifest
├── docs/technical-audit/      # THIS audit
└── src/
    ├── main.tsx               # React entry
    ├── index.css              # Tailwind + theme tokens
    ├── instrumentation.tsx    # error dialog overlay
    ├── pages/                 # Landing, Dashboard, CreateAgent, AgentStudio,
    │                          #   TestLab, Tools, Settings, Auth, NotFound
    ├── components/            # Brand, DeployPanel, SchedulePanel, AppSidebar,
    │   │                      #   RequireAuth, LogoDropdown, ui/* (shadcn)
    ├── hooks/                 # use-auth.ts, use-mobile.ts
    ├── lib/
    │   ├── utils.ts, i18n.tsx, vly-integrations.ts
    │   └── agent/             # THE ENGINE (pure modules + tests)
    │       ├── spec.ts, normalize.ts, validation.ts, resolution.ts,
    │       │   compiler.ts, readiness.ts, permissions.ts, feasibility.ts,
    │       │   errors.ts, guide.ts
    │       ├── toolSchema.ts, toolMessages.ts
    │       ├── executors.ts, urlSafety.ts
    │       ├── knowledge.ts
    │       ├── llm-ish helpers: normalizeApiKey.ts, finalOutput.ts
    │       ├── secret/api: apiKey.ts, approvalNotify.ts, schedulerPolicy.ts,
    │       │   demoWorkspace.ts, portable.ts
    │       ├── harness.ts     # test helpers
    │       └── *.test.ts      # 22 test files
    ├── types/                 # agent.ts, global.d.ts, vite-env.d.ts
    └── convex/                # backend (Convex functions)
        ├── schema.ts (605 lines, ends `{ schemaValidation: false }`)
        ├── runtime.ts (1801)  # the one engine
        ├── runtimePersistence.ts, runtimeContext.ts, enginePersistence.ts
        ├── architect.ts, demo.ts, seed.ts, registry.ts, tools.ts
        ├── agents.ts, executions.ts, approvals.ts, approvalNotifications.ts
        ├── runtimeNotify.ts, schedules.ts, crons.ts
        ├── deployments.ts, deploymentContext.ts, deploymentView.ts,
        │   agentPackages.ts, apiKeys.ts, publicApi.ts, http.ts
        ├── knowledge.ts, llm.ts, llmConfig.ts, llmtypes.ts
        ├── secretVault.ts, secretStore.ts, secretNames.ts, settings.ts
        ├── auth.ts, auth.config.ts, auth/emailOtp.ts, authz.ts, users.ts
        ├── demoWorkspace.ts, rateLimits.ts, evaluations.ts, preflight.ts
        └── _generated/        # Convex codegen (never hand-edit)
```

## 2. Critical files

For each: FILE / PURPOSE / USED BY / CRITICALITY / RELATED TESTS.

### Runtime-critical

| FILE | PURPOSE | USED BY | CRITICALITY | TESTS |
|---|---|---|---|---|
| `src/convex/runtime.ts` | the only execution engine | all origins | runtime-critical | `agentLoop.e2e`, `p0Hardening.e2e`, `v1Hardening.e2e`, `finalOutputSerialization.e2e`, probe |
| `src/lib/agent/compiler.ts` | spec → `RuntimeConfig` | runtime, architect, studio | runtime-critical | `engine`, `scenarios`, `pipeline.e2e` |
| `src/lib/agent/resolution.ts` | tool dependency resolution + registry gate | compiler, architect | runtime-critical | `toolResolution`, `architectToolReferences.e2e` |
| `src/lib/agent/executors.ts` | tool side effects | runtime | runtime-critical | `engine`, `ssrf.e2e`, `webSearchLiveProtocol.e2e` |
| `src/lib/agent/toolMessages.ts` | tool message contract | runtime, llm | runtime-critical | `agentLoop.e2e`, probe |
| `src/lib/agent/toolSchema.ts` | argument validation | runtime | runtime-critical | `webSearchArguments.e2e`, probe |
| `src/lib/agent/finalOutput.ts` | deterministic final serialization | runtime | runtime-critical | `finalOutputSerialization.e2e` |

### Security-critical

| FILE | PURPOSE | CRITICALITY | TESTS |
|---|---|---|---|
| `src/lib/agent/urlSafety.ts` | SSRF guard, DNS pinning, redirect validation | security-critical | `ssrf.e2e` |
| `src/convex/secretVault.ts` | AES-256-GCM at-rest crypto, HKDF keys | security-critical | `secretsAtRest.e2e`, `secrets.test` |
| `src/convex/secretStore.ts` | owner-scoped secret access (never returns values) | security-critical | `secretsAtRest.e2e` |
| `src/convex/authz.ts` | ownership primitives, `AuthzError` | security-critical | `authz.test`, `v1Hardening.e2e` |
| `src/convex/llmConfig.ts` | platform-credential isolation | security-critical | `apiKeyHandling.e2e`, probe |
| `src/convex/authz.ts` / `apiKeys.ts` / `publicApi.ts` | API-key auth | security-critical | `p0SecurityRegression.e2e` |

### Persistence-critical

| FILE | PURPOSE | CRITICALITY | TESTS |
|---|---|---|---|
| `src/convex/schema.ts` | table/index/validator definitions | persistence-critical | (drives all e2e) |
| `src/convex/runtimePersistence.ts` | session vs owner gateway | persistence-critical | `p0SecurityRegression.e2e` |
| `src/convex/enginePersistence.ts` | internal mutation gateway | persistence-critical | `deployment.e2e`, `p0Hardening.e2e` |
| `src/convex/executions.ts` | claim/resume/stale recovery | persistence-critical | `p0Hardening.e2e`, probe |
| `src/convex/agents.ts` | agent + version lifecycle | persistence-critical | `pipeline.e2e`, `v1Hardening.e2e` |

### Frontend-only

`src/pages/*.tsx`, `src/components/*.tsx`, `src/components/ui/*`,
`src/hooks/*`, `src/lib/i18n.tsx`, `src/index.css`, `src/main.tsx`,
`src/instrumentation.tsx`. No direct test coverage.

### Configuration / build

`package.json`, `vite.config.ts`, `vitest.config.ts`, `vitest.setup.ts`,
`convex.json`, `eslint.config.js`, `components.json`, `index.html`, `main.ts`.

### Legacy / dead-looking code

- `src/convex/demo.ts` — deterministic demo generator; **used** (Architect demo
  fallback), not dead.
- `seedToolsIfEmpty` (`seed.ts`) — an alias for `seedTools`, retained for
  backwards compatibility; not referenced by the current UI path.
- `RUNTIME_CAPABILITIES` / `RUNTIME_TARGETS` entries marked ROADMAP in
  `portable.ts` — declared capability metadata, no implementation behind them.
- `notifyExecutor` (`executors.ts`) — defined and reachable, but `live:false`
  returns an explicit failure in Live Mode.
- `schedulerExecutor` — same shape: reachable fallback, `live:false`; the real
  schedule is created by the runtime's scheduler hook, not this executor.

### Duplicate logic (intentional)

- Registry entry construction exists in `registry.ts` (`toRegistryEntry`) and in
  `seed.ts` (`builtinRegistryEntries`) — both converge on the same shape and are
  used by different read paths (queries vs. execution).
- Tool id normalization appears in both `registry.ts` and `resolution.ts`
  (`slugify`); they agree on the "lowercased underscore" rule.
- Reconciliation logic exists once (`reconcileBuiltinToolsIn`) and is shared by
  the client and internal entry points.

### Potentially dangerous code paths (documented, not changed)

- `getExecutor()` silently falls back to `mockExecutor` for an unknown executor
  id — a registry typo would produce mock output labelled as a real result
  (TD-09).
- `schemaValidation: false` in `schema.ts` — Convex does not enforce field types
  at write time; correctness depends on mutations being disciplined (TD-06).
- Synchronous in-action runtime — long provider runs live inside one Convex
  action (TD-07).
