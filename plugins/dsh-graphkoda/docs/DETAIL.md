# GraphKoda for DeepSeek Harness

This bundle adds a graph-first coding agent preset and a Host plugin that exposes the
first working slice of the GraphKoda contract in this repository:

- **Git intent journal** — append-only task and intent records stored on the separate
  branch `graphkoda/intent` (not the code branch), using Git plumbing so the working
  tree is untouched. Every event is an immutable JSON file; writes use optimistic
  concurrency and optional idempotency keys.
- **Code graph index** — walks source files (excluding `node_modules`, build output
  and caches), extracts files and common language declarations, parses `@graphkoda`
  marker payloads, resolves marker anchors to files/symbols, and writes a bounded
  cache under `.git/graphkoda/index.json`.
- **Deterministic checks** — `markers.parse` and `graph.integrity` are required by
  default; `workspace.clean` is an optional check. Reports are stored under
  `.git/graphkoda/checks/` with the latest report in `last.json`.
- **GraphKoda agent preset** — a dedicated agent preset with the step-by-step
  graph-first workflow, alongside the usual file, shell, search, planning and
  compaction tools.

## Tools

| Tool | Purpose |
|---|---|
| `gkd_context` | Bounded context: task intent, repository state, code-graph slice around changed files, latest checks. |
| `gkd_search` | Search indexed files, extracted symbols and semantic marker nodes. |
| `gkd_task` | Create tasks; record `USER_PROMPT`, `AGENT_COMMENT`, `PLAN`, `DECISION`, `CONSTRAINT` and other intent events; show/list tasks; link commits; update state and relations. |
| `gkd_sync` | Rebuild the code-graph index and report parse/anchor diagnostics. |
| `gkd_checks` | List checks and run required or selected checks over the current index. |

The default task id is attached per session after the first `gkd_task create` or
`record` call. `gkd_task record` auto-creates a task if none is attached.

## Scope and limitations

This is the first plugin/agent slice, not the full backend from the design:

- The GraphQL server from `graphkoda.schema.graphql` is not implemented yet; the
  plugin exposes equivalent tool operations locally and uses the schema/instruction
  documents as the contract reference.
- Git journal reads/writes are local-only (no remote push/pull in this MVP).
- The code graph is a lightweight index of files, common symbols and explicit
  `@graphkoda` markers; full language-specific extraction and the higher semantic
  layers remain future work.
- Tests/fuzzing, observability and infrastructure operations are not wired as
  providers yet. The agent preset must report them as unavailable rather than
  inventing evidence.
- Required checks run on demand via `gkd_checks`; server-side post-commit hooks/CI
  gating are future work.

## Configuration

The bundle patch sets:

- `intentBranch`: `graphkoda/intent`
- `intentRoot`: `.graphkoda/intent`
- `requiredChecks`: `markers.parse`, `graph.integrity`

The repository is resolved from the current session working directory (walking up
to the Git root), so the plugin works for any workspace repository. No tokens or
additional services are required.
