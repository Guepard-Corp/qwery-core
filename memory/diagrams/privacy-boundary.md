# Privacy boundary

ADR #28 — the LLM never receives row-level data.
ADR #31 — the invariant is enforced by `tooling/privacy-check.ts` in pre-push and CI.
ADR #38–#44 — visibility levels A/B, statement-wide sensitive rules, minimum group size, external access, error codes, the shared runtime and the conformance package.

```mermaid
flowchart LR
  subgraph Local["Local trust zone (no leak)"]
    Engine[(Compute: DuckDB in the CLI,<br/>the platform engine on the server)]
    Rows["Row values"]
    Render["Renderer (Mustache in the CLI,<br/>result pages on the server)"]
    UI["User interface"]
  end

  subgraph Shape["Turn shape (turnResultShape)"]
    direction TB
    Level["level A or B<br/>(strictest scope wins)"]
    Sensitive["sensitive columns =<br/>classifications ∪ detector(catalog)"]
    Limits["maxGroups, minGroupSize"]
  end

  subgraph Boundary["Privacy boundary"]
    direction TB
    SchemaOut["columns + types"]
    SchemaQuery["{ ok, columns }"]
    AggOut["level A: { ok, row }<br/>one row of aggregates"]
    GroupsOut["level B: { ok, groups }<br/>≤ maxGroups rows, each ≥ minGroupSize,<br/>keys on non-sensitive columns"]
    Ack["{ ok, rowCount }"]
    Err["{ ok: false, error: '[code] sentence' }"]
  end

  subgraph Remote["LLM (untrusted for data)"]
    Model["Cloud or local model"]
  end

  Shape --> AggOut
  Shape --> GroupsOut

  Engine -- "describeSql(sql)" --> SchemaQuery
  Engine -- "catalog" --> SchemaOut
  Engine -- "validated query + answer" --> AggOut
  Engine -- "validated query + answer" --> GroupsOut
  Engine -- "engine error → code" --> Err
  Engine -- "rows" --> Render
  Render --> UI

  SchemaOut --> Model
  SchemaQuery --> Model
  AggOut --> Model
  GroupsOut --> Model
  Err --> Model

  Model -- "tool calls only" --> Boundary
  Boundary -. "never crosses" .-> Rows

  Render -- "renders for the user" --> Ack
  Ack --> Model

  classDef leak fill:#dc2626,color:#fff,stroke:#991b1b
  classDef safe fill:#16a34a,color:#fff,stroke:#166534
  class Rows leak
  class SchemaOut,SchemaQuery,AggOut,GroupsOut,Ack,Err safe
```

**The privacy-safe channels** (always pass through):
1. `schema(target)`, `searchSchema`, `expandSchema` → column metadata (names and types), no values
2. `describeQuery(sql)` → `{ ok, columns }`, the output column metadata, without executing
3. `present(sql, ...)` → `{ ok, rowCount }`; the rows go to the user, never to the model
4. Any failure → `{ ok: false, error: '[code] sentence' }`; an engine's own text never reaches the model (ADR #42)

**The auditable leaks** (intentional, validated twice: the query before execution, the answer after):
- Level A — `runQuery(sql)` returns one row whose every column is an aggregate.
- Level B — `runQuery(sql)` may group: at most `maxGroups` rows, every non-aggregate projection a group key on a non-sensitive column, a `COUNT(*) AS <name>` projection, and every group at least `minGroupSize` rows.
- At both levels a sensitive column may only be counted, whole-row references are refused, and with sensitive columns only plain tables may be read (ADR #39). File and network functions are refused (ADR #41).

**Where the rules live**
- `packages/domain/src/agent-query-validator.ts` — `validateAgentQuery(sql, shape)`, `validateAgentAnswer(answer, shape, sql)`, `validateExternalAccess(sql)`; the legacy `aggregate-validator.ts` still holds the level A projection rules.
- `packages/domain/src/sql-reference-scan.ts` — statement-wide references, derived relations, external access.
- `packages/domain/src/model-visibility.ts` — `effectiveVisibility`, `turnResultShape`, the model-visible output shapes and `toModelError`.
- `packages/domain/src/column-classification.ts` — the personal-data detector and the merge with user tags.
- `packages/agent-factory-sdk/src/tools.ts` (cli profile) and `server-tools.ts` (server profile) — the only callers that turn a compute answer into model output.
- `packages/conformance` — `runAgentComputeConformance` proves an `AgentCompute` adapter keeps the boundary.
- `tooling/privacy-check.ts` — static checks that the tools keep calling the validators in that order.
