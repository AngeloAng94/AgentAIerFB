# 06 — Agent Lifecycle

This document follows an agent from a prompt to a deployed, pinned execution, and
records exactly which mutations create a new version. The task specification warns
against blindly repeating the claim that *every* change creates an immutable
version; the verified behavior is below.

## 1. Creation

```mermaid
sequenceDiagram
  participant U as User
  participant A as Architect action
  participant S as Studio
  participant DB as Convex
  U->>A: prompt (CreateAgent)
  A->>A: feasibility (no LLM if unsupported)
  A->>A: LLM/demo -> normalize -> registry gate (dropUnresolvedToolReferences)
  A-->>U: specification + droppedTools
  U->>S: review / save
  S->>DB: agents.create (v1 snapshot)
```

- `architect.analyzeIntent` / `architect.generateSpecification` require a session,
  run reconciliation + feasibility, then generate (live) or synthesize (demo) the
  specification, normalize it (`normalizeToSpecification`), and run the registry
  gate.
- The **registry gate** (`dropUnresolvedToolReferences`) removes any tool
  reference the registry cannot resolve and reports it in `droppedTools`. This is
  the last point where an invented tool can be stopped (doc 07 §6).
- `agents.create` inserts the agent with `version: 1` and writes an
  `agentVersions` v1 snapshot. If `specification` is provided it is snapshotted;
  otherwise the whole agent document is snapshotted. `userId` comes from the
  session, never the payload.

## 2. Editing

| Mutation | What it changes | Version bump? | Snapshot written? |
|---|---|---|---|
| `agents.updateWithVersion` | full specification + top-level mirrors (name, description, goal, role, instructions, domain, model, toolIds, knowledge, workflow, triggers, output, permissions, guardrails) | **YES** (`version + 1`) | **YES** |
| `agents.update` | `name`, `instructions`, `status` only | **NO** | **NO** |
| `agents.restoreVersion` | copies an old snapshot into a new version | **YES** | **YES** (note `Restored from vN`) |

### Verified divergence (documented, not fixed)

`agents.update` patches the **top-level** `instructions` field without bumping the
version and without a snapshot. The compile pipeline reads the specification from
`toSpecificationInput(doc)`, which merges the embedded `doc.specification` **over**
the document (`{ ...doc, ...embedded }`). So when an agent carries a
`specification.instructions`, a top-level `instructions` edit made through
`agents.update` is **overridden** by the embedded specification and may not affect
a compiled run. See TD-02 in doc 16.

## 3. Immutable versions

- `agentVersions` is append-only; a snapshot is never rewritten. Executions record
  the version they used (`agentVersionId`), and historical runs are never
  migrated.
- A new version is created by `updateWithVersion` and `restoreVersion` only.

## 4. Draft / status behavior

- `agentStatusValidator` and the `agents.status` field track
  `draft | validated | testing | approved | deployed`.
- `agents.update` can move `status` without a version bump. Status is a label +
  gate input; it is not a versioned artifact.

## 5. Deployment pinning

- `deployments.deploy` compiles the requested version through
  `compileSpecification` **before** creating the deployment, then pins the
  `agentVersion` and the READY knowledge document ids
  (`knowledgeDocumentIds`).
- A deployed run therefore compiles the **pinned** snapshot, not the agent's live
  specification. Editing the agent after deployment does not change a running
  deployment until it is redeployed.
- `deployments.redeploy` / `disable` / `remove` manage the lifecycle.

## 6. Execution pinning by origin

| Origin | Specification source |
|---|---|
| Test Lab (session) | the agent's current specification |
| Deployment API / webhook | the deployment's pinned `agentVersion` + pinned knowledge docs |
| Scheduler | `schedule.agentVersion` (pinned at tick time) |
| Approval resume | the **pinned** version — mode is immutable across the pause |

`executions.create` clamps a requested `agentVersion` to `<= agent.version`, so no
client can request a future version.

## 7. Removal

`agents.remove` deletes the agent document and its `agentVersions` rows. It does
**not** cascade to executions, knowledge documents, schedules, or deployments —
those references remain (a documented lifecycle gap; see doc 16).
