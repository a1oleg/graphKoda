# DSH supergraph extractor

Extracts the plugin composition and wiring graph of a DeepSeek Harness (DSH)
checkout into a GraphKoda-compatible JSON graph.

The fork used for the first extraction is
[`a1oleg/deepseek-harness`](https://github.com/a1oleg/deepseek-harness).

## Why the existing extractors were not enough

The TypeScript function-flow extractor and the v0 architecture projector can
read individual functions, calls and types inside the DSH packages, but they do
not understand the DSH/Cordis composition layer:

- YAML patch layers (`cordis.patch.yml`, `presets/*.patch.yml`) and their
  `!!js` expressions;
- bundles, `dsh.bundle.patch` manifests, presets and plugin rows;
- row overrides, nested groups, isolation scopes and preset plugin lists;
- row name → package subpath → exported source module resolution;
- Cordis `inject` requirements, service declarations in
  `declare module '@deepseek-ai/cordis'`, and `Service` subclasses;
- tools, prompt sections, commands, events, slots and routes registered through
  `ctx.*` calls, including registrations inside helper modules;
- `dsh.client` dependency wiring and package-to-package dependency edges.

These are the "overwriting/обвязка" facts that live outside ordinary function
flow. Without them the graph sees code but not which plugin composition makes it
active, which services it needs or which model-facing capabilities it adds.

## What is extracted

Nodes:

- `dsh.package` — every workspace package (name, path, version, dsh flags);
- `dsh.bundle` — packages declaring `dsh.bundle.patch`;
- `dsh.patchFile` — production patch files referenced by bundles;
- `dsh.preset` — presets declared by `@deepseek-ai/dsh-agent-preset` rows;
- `dsh.pluginRow` — every row occurrence (`insert`, `override`, `preset`);
- `dsh.rowKey` — logical row identity used for overrides;
- `dsh.sourceFile` — indexed TypeScript/TSX source files in package `src`;
- `dsh.service` — Cordis services declared/augmented on `Context`;
- `dsh.tool`, `dsh.promptSection`, `dsh.promptVariable`, `dsh.command`,
  `dsh.event`, `dsh.slot`, `dsh.route`;
- `dsh.configKey` — keys of `Config = z.object({...})`.

Edges include:

- `IMPLEMENTED_BY_PACKAGE`, `APPLIES_PATCH`, `DEFINES_PRESET`;
- `CONTAINS_ROW`, `CONTAINS_CHILD_ROW`, `INSTANCE_OF`,
  `OVERRIDES_ROW_KEY`, `DECLARED_BY_ROW`;
- `TARGETS_PACKAGE`, `RESOLVES_TO_FILE`;
- `DEPENDS_ON`, `PEER_DEPENDS_ON`, `CLIENT_INJECTS`;
- `DECLARES_SERVICE`, `PROVIDES_SERVICE`, `IMPLEMENTS_SERVICE`,
  `REQUIRES_SERVICE`, `GETS_SERVICE`;
- `REGISTERS_TOOL`, `DEFINES_TOOL`, `REGISTERS_PROMPTSECTION`,
  `REGISTERS_PROMPTVARIABLE`, `REGISTERS_COMMAND`, `INJECTS_SLOT`,
  `REGISTERS_SLOT_ENTRY`, `REGISTERS_ROUTE`, `LISTENS_EVENT`, `EMITS_EVENT`;
- `CONTAINS_SOURCE`, `HAS_CONFIG_KEY`.

Each node/edge carries `layer`, `provenance=INFERRED`, `status=EXTRACTED`,
`schemaVersion=0.1` and evidence with repository path/line where available.
Rows also keep their bundle/preset/operation/disabled/config keys.

## Run

From the graphKoda checkout:

```powershell
npm run graph:dsh:supergraph -- --repo C:\GitHub\deepseek-harness
```

Default output goes to `<dataRoot>/deepseek-harness/dsh-supergraph.json` using
`graphKoda.local.json`; pass `--out <file>` to override.

Output from the current fork (`a1oleg/deepseek-harness`, commit at extraction):

- 7,485 nodes, 16,746 edges;
- 486 packages, 4,271 source files;
- 38 bundles, 47 patch files, 5 presets, 654 plugin rows, 421 row keys;
- 286 services, 84 tools, 33 prompt sections, 7 commands, 143 events,
  279 slots, 10 routes;
- 12 diagnostics for genuinely dynamic names (runtime MCP server names,
  conditional prompt instructions, tool factories whose names depend on
  arguments/config).

## Known boundaries

- The extractor is static; runtime-created MCP tools and names composed from
  runtime values are reported as diagnostics instead of guessed.
- It indexes workspace packages and their `src`; tests/fixtures are excluded.
- Generated `lib`/`dist` output is not indexed; source module resolution maps
  `lib/*.js` export targets back to `src/*.ts`.
- It does not evaluate `!!js` expressions or `disabled` conditions; it keeps
  them as row properties for later policy evaluation.
- Profile compositions (user patch order/activation) are represented by bundle
  layers and row keys, not by executing the DSH loader.

## Verification

```powershell
node graph/dsh-extract/verifyDshSupergraph.mjs --graph C:\GitHub\graphKoda-data\deepseek-harness\dsh-supergraph.json
```

The verifier checks graph integrity and real composition examples from this
checkout, including `standard` preset → `tool-fs` row → package/source →
registered `read`/`write`/`edit` tools, `tools` service ownership, and the
persona prompt sections.

## Agent execution graph

`extractDshAgentGraph.mjs` extracts the actual execution graph of the DSH agent
loop from `packages/core/agent-loop/src/agent.ts`, `index.ts` and the anchored
tool sources. It emits:

- agent functions/methods (`ReactLoopAgent.*`, `ToolsService.execute`, tool
  handlers) and their call sites;
- real loop nodes (`while`, `for-of`, `for-await-of`) with containing symbol and
  source line;
- session/hook event nodes from `session.append(...)` and `dispatch.*(...)`;
- semantic stage nodes loaded from the separate
  [`agent-stages.json`](./agent-stages.json) mapping;
- `IMPLEMENTED_BY` / `USES_TOOL` edges from semantic stages to real code/tool
  anchors;
- `FLOWS_TO` / `BRANCH` / `LOOP_BACK` semantic transitions;
- trace-point nodes (`dsh.tracePoint`) with logger strategy, event names,
  payload fields and `OBSERVES_EVENT` / `OBSERVES_TOOL` edges.

The mapping is deliberately separate from the extractor: the extractor discovers
the technical graph; the mapping asserts what the stages mean and where their
logger hooks are. The graph records `provenance=ASSERTED` for mapping-derived
nodes and `INFERRED` for code-derived nodes.

```powershell
npm run graph:dsh:agent -- --repo C:\GitHub\deepseek-harness
npm run graph:dsh:agent-verify
```

Output: `<dataRoot>/deepseek-harness/dsh-agent-graph.json`.

The agent graph diagram is generated from that graph:

```powershell
npm run graph:dsh:agent-drawio
```

Output: `graph/draw/DSH-Agent-Execution.drawio` with pages:

1. **Agent stage flow** — semantic stages and their FLOWS_TO / BRANCH / LOOP_BACK
   transitions, including the turn, retry and step loops.
2. **Code anchors & loops** — semantic stage → actual functions/calls/loops/tools
   overlay with real `IMPLEMENTED_BY` and `USES_TOOL` links.
3. **Trace points** — logger placement per stage: DSH session events, hooks,
   `dsh-tool` observers and their payload fields.
4. **Sequence view** — sequence-style lifelines for Inbox, AgentLoop, Session log,
   SystemPrompt, LLM, Tools pipeline, FS tools and Shell tools, with semantic
   stage IDs, trace-point annotations and retry/next-step self-loops.

Validated through gkExplorer's rendered draw.io engine with zero findings on all
four pages.

The sequence view is also written as a standalone file for direct opening:

```powershell
npm run graph:dsh:agent-drawio
```

`graph/draw/DSH-Agent-Sequence.drawio` contains the same sequence page alone.

## Diagram

`dev/renderDshSupergraphDrawio.mjs` renders the extracted supergraph to a
three-page editable draw.io document:

```powershell
npm run graph:dsh:drawio
```

Output: `graph/draw/DSH-Supergraph.drawio`.

Pages:

1. **Supergraph anatomy** — real entity counts and relation kinds.
2. **Standard preset** — the 32 rows / 30 target packages of the web-app
   `standard.patch.yml`, grouped into readable capability categories.
3. **Service wiring** — selected standard-preset packages and their extracted
   `REQUIRES_SERVICE` edges with `PROVIDES_SERVICE` providers.

The diagram is validated through gkExplorer's rendered draw.io engine:

```powershell
node C:\GitHub\gkExplorer\src\cli.mjs validate_diagram --file C:\GitHub\graphKoda\graph\draw\DSH-Supergraph.drawio --mode rendered --page 0
node C:\GitHub\gkExplorer\src\cli.mjs validate_diagram --file C:\GitHub\graphKoda\graph\draw\DSH-Supergraph.drawio --mode rendered --page 1
node C:\GitHub\gkExplorer\src\cli.mjs validate_diagram --file C:\GitHub\graphKoda\graph\draw\DSH-Supergraph.drawio --mode rendered --page 2
```
