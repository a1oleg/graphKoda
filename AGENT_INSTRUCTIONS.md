# GraphKoda — Agent Code Generation and Graph Markup Instructions

**Version:** 0.2-draft  
**Schema contract:** [`graphkoda.schema.graphql`](./graphkoda.schema.graphql)  
**Graph storage model:** one canonical Neo4j property graph  
**Audience:** AI coding agents that generate or modify code for GraphKoda-enabled repositories

---

## 1. Mission

Generate or modify source code so that GraphKoda can deterministically extract:

1. a language-specific syntax graph;
2. statically derivable semantic relationships;
3. explicitly declared semantic elements and relationships;
4. one canonical, addressable graph in Neo4j;
5. validation results that can be fed back to the coding agent.

The agent MUST consult the GraphQL SDL linked above before creating semantic markers. The SDL defines the transport and core graph contract. Layer-specific semantics and constraints are supplied by the registered Layer Registry and validation rules available to the project.

The agent MUST NOT invent schema fields, layer identifiers, node kinds, relationship kinds or validation rule identifiers.

## 2. System workflow

The expected system loop is:

```text
Task / Requirements
       |
       v
AI Coding Agent
  |            |
  |            +--> GraphKoda semantic markers
  +---------------> Source code
                         |
                         v
                 GraphKoda Extractor
                   |             |
                   |             +--> resolve marker anchors
                   +--> parse source / extract syntax
                   +--> derive static semantic relations
                         |
                         v
                 One canonical Neo4j graph
                         |
                         v
                 Validation Engine
                         |
              named resolver dispatch
                         |
                Cypher + other checks
                         |
                         v
                 Validation Report
                         |
               pass / fail / inconclusive
                         |
                         v
                  Agent feedback
                         |
                  repair iteration
```

There is **one canonical graph**, not a separate physical graph for each layer.

Syntax nodes, semantic nodes and relationships from different layers coexist in the same Neo4j graph. Layers are logical classifications and query projections over that graph. A single node may participate in multiple semantic dimensions through its labels, properties and relationships; do not create duplicate nodes merely to represent different interpretations.

## 3. Read the contract before authoring

Before generating or modifying code, the agent MUST:

1. Read `graphkoda.schema.graphql`.
2. Read the repository's registered Layer Registry and relevant validation rule descriptions, if provided.
3. Inspect existing GraphKoda markers and graph identifiers in the affected area.
4. Identify existing architectural units, processes, contracts, events and state models relevant to the task.
5. Reuse existing semantic IDs where the conceptual entity already exists.

The GraphQL schema is the authoritative contract for the marker payload shape and core graph API. The Layer Registry is authoritative for layer-specific node kinds, relationship kinds, properties and endpoint constraints. If the registry is unavailable or a required kind is undefined, do not guess: report the missing specification.

## 4. What to mark — and what not to mark

The agent writes code and declares semantic facts. The extractor derives everything that can be established deterministically from source.

### 4.1 Do not manually mark ordinary syntax

The extractor is responsible for:

- declarations, functions, parameters and expressions;
- statements and blocks;
- imports and ordinary calls;
- branches, loops, returns and exception paths;
- variable reads, writes and statically derivable data flow;
- ordinary type information available from the language frontend.

Do not create semantic marker entries that merely duplicate these facts.

### 4.2 Mark semantic information that code alone cannot establish reliably

Examples include:

- the business or architectural identity of a process;
- the responsibility of an architectural unit;
- the business meaning of a value or event;
- ownership of a process or state machine;
- the intended relationship between an implementation and a requirement;
- domain-specific lifecycle semantics;
- contracts and invariants not expressed by the language's type system;
- the intended role of an external integration.

A marker is an assertion, not proof. The extractor records its provenance as `ASSERTED`; validators may later verify, contradict or leave it unverified.

## 5. Canonical graph model

The SDL defines the core representation:

- `GraphNode` — any addressable graph entity;
- `GraphEdge` — a directed, typed relationship between graph nodes;
- `SourceAnchor` — a resolvable link from a semantic assertion to source;
- `GraphSnapshot` — a repository revision's graph state;
- `GraphKodaMarker` — the payload embedded in or associated with source;
- `ValidationReport` and `ValidationIssue` — deterministic validation output.

All semantic node and edge IDs MUST be stable and unique within the repository namespace.

### 5.1 Stable identity

Use the repository's established ID convention. If none exists, use a namespaced identifier such as:

```text
urn:graphkoda:<repository>:<domain>:<logical-name>
```

Examples:

```text
urn:graphkoda:shop:process:create-order
urn:graphkoda:shop:event:order-created
urn:graphkoda:shop:state:payment-pending
urn:graphkoda:shop:requirement:customer-authorized
```

Rules:

- Never use line numbers or character offsets as identity.
- Do not use a generated random ID for an entity that has a stable conceptual identity.
- Preserve IDs across ordinary refactoring and implementation changes.
- Create a new ID only when a genuinely new semantic entity is introduced.
- Do not reuse a deleted entity's ID for a different concept.

### 5.2 Source anchors

Every source-backed declaration MUST have at least one source anchor.

Use:

- `SYMBOL` for a named function, method, class, module or other resolvable symbol;
- `STATEMENT` for a particular statement or block inside a containing symbol, using a stable `localId`;
- `FILE` for a file-level declaration where no narrower symbol is appropriate.

`repositoryPath` MUST be repository-relative and normalized. Do not use machine-specific absolute paths.

A statement anchor MUST resolve uniquely. If it cannot be attached unambiguously, restructure the code or report the limitation; do not guess.

A source anchor is a location, not the identity of the semantic entity. Moving code must not change the semantic ID.

## 6. Marker authoring

The marker payload MUST conform to `GraphKodaMarker` in `graphkoda.schema.graphql`.

The preferred source carrier is a language-appropriate structured comment. The extractor must recognize the carrier and attach the marker to the intended source element.

Illustrative TypeScript form:

```typescript
/* @graphkoda
{
  "schemaVersion": "0.1",
  "nodes": [
    {
      "id": "urn:graphkoda:shop:process:create-order",
      "layer": "architecture",
      "kind": "process",
      "name": "Create Order",
      "properties": {
        "responsibility": "Create an order from a validated customer request"
      },
      "anchors": [
        {
          "kind": "SYMBOL",
          "repositoryPath": "src/orders/createOrder.ts",
          "language": "typescript",
          "symbol": "createOrder"
        }
      ],
      "provenance": "ASSERTED",
      "schemaVersion": "0.1"
    }
  ],
  "edges": []
}
*/
export async function createOrder(request: CreateOrderRequest) {
  // implementation
}
```

This example illustrates the payload envelope only. The values `architecture` and `process` are valid only if they are registered in the project's Layer Registry. The agent MUST use the exact registered identifiers and required properties.

### 6.1 Relationship declarations

Declare semantic relationships by stable IDs and explicit endpoints:

```json
{
  "id": "urn:graphkoda:shop:relation:create-order-emits-event",
  "layer": "event_protocol",
  "kind": "EMITS",
  "from": "urn:graphkoda:shop:process:create-order",
  "to": "urn:graphkoda:shop:event:order-created",
  "properties": {},
  "provenance": "ASSERTED",
  "schemaVersion": "0.1"
}
```

The example relationship is illustrative. Its layer, kind, endpoint types and required properties MUST be confirmed by the registry.

A relationship may be declared next to either endpoint. The extractor MUST merge identical declarations deterministically and report conflicting declarations. Do not create a second edge merely because the same relationship is visible from another source location.

### 6.2 Marker placement

- Place markers as close as practical to the source element they describe.
- Prefer symbol anchors when the semantic assertion applies to the whole symbol.
- Use statement anchors when it applies only to a particular region.
- Do not attach a marker to a nearby but semantically unrelated declaration.
- Keep marker payloads small; use references to shared semantic entities rather than repeating their descriptions.
- If the project uses sidecar manifests instead of comments, follow that project's carrier convention. The payload must still conform to the SDL.

## 7. Layer guidance

The following are conceptual dimensions, not separate physical graphs. Use only layer identifiers and kinds registered by the project.

| Layer | Agent responsibility |
|---|---|
| `syntax` | Normally no agent annotations; extracted from source |
| `control_flow` | Normally extracted; annotate only non-obvious semantic meaning |
| `data_flow` | Normally extracted; annotate domain meaning and provenance when needed |
| `call_dependency` | Extract calls/imports; annotate architectural responsibility and boundary meaning |
| `state_lifecycle` | Declare domain states, lifecycle ownership and meaningful transitions |
| `effect_resource` | Identify semantically important external effects and resource responsibilities |
| `event_protocol` | Declare meaningful events, message contracts, producers and consumers |
| `type_contract` | Declare invariants, preconditions, postconditions and guarantees not captured by ordinary types |
| `architecture` | Declare systems, components, architectural units, responsibilities and decomposition |
| `intent_requirement` | Link implementation to supplied goals, requirements and business rules |
| `runtime_deployment` | Use deployment configuration or runtime evidence; do not infer actual topology from source alone |
| `verification_evidence` | Link tests, assertions and traces to the elements or requirements they verify |

Important distinctions:

- A function call is not automatically a business process.
- A variable is not automatically a domain state.
- A network call is not automatically a complete business event.
- A type declaration is not proof of a business invariant.
- A test's existence is not proof that a requirement is satisfied.
- A static dependency is not necessarily a runtime communication path.

Do not assume all graph layers are DAGs. Cycles are valid wherever the registered layer semantics allow them.

## 8. Single-graph and cross-layer rules

The graph store is a single canonical Neo4j property graph.

The agent MUST:

- reuse the same node ID when one semantic entity participates in multiple layers;
- represent cross-layer relationships as edges in the same graph;
- use layer and kind metadata to distinguish graph dimensions;
- avoid creating duplicate semantic nodes for different projections;
- preserve direction and meaning of every relationship;
- avoid assuming that all edges represent calls or control flow.

A syntax node and a semantic entity may be distinct nodes connected by an explicit source/realization relationship if the graph model requires both identities. Do not collapse distinct concepts merely because they share a source anchor.

## 9. Incremental changes

When modifying existing code:

1. Inspect existing markers and IDs before editing.
2. Preserve IDs for unchanged semantic entities.
3. Update anchors when code moves or is renamed.
4. Update relationships when their meaning or endpoints change.
5. Remove obsolete declarations when the represented concept no longer exists.
6. Do not leave stale anchors or dangling relationships.
7. Do not rewrite unrelated markers or normalize the whole repository unnecessarily.

The extractor is responsible for reconciling the changed source with the canonical graph snapshot. The agent is responsible for keeping declarations semantically accurate.

## 10. Validation and repair loop

After code generation or modification, the orchestrating system runs extraction and validation. The agent MUST treat returned validation issues as structured feedback, not as optional suggestions.

Validation is performed in layers:

1. **Marker/schema validation** — payload shape, required fields, supported schema version.
2. **Anchor validation** — source anchors resolve uniquely to current source elements.
3. **Graph integrity** — unique IDs, existing endpoints, valid relationship kinds and endpoint compatibility.
4. **Layer constraints** — registered properties, cardinalities and allowed relationships.
5. **Semantic constraints** — process, lifecycle, contract and architecture rules.
6. **Implementation evidence** — compiler, tests, AST checks, runtime evidence or other applicable checks.

The validation engine dispatches named, versioned rules through resolvers. Resolvers may execute Cypher queries against the single Neo4j graph and may invoke non-Cypher checks where required, such as AST anchor resolution, language compiler checks or test execution.

Cypher is the query mechanism for graph-resident constraints; it is not assumed to be the only validation mechanism.

### 10.1 Responding to validation issues

For each issue:

1. Read its `ruleId`, severity, message, affected node and edge IDs, source anchors and evidence.
2. Determine whether the issue is caused by generated code, a semantic declaration, extraction, schema configuration or the validator itself.
3. Modify code or markers only when the issue is attributable to the implementation or its declarations.
4. Do not change code merely to silence a suspected schema, extractor or validator defect.
5. Preserve unrelated IDs and relationships.
6. Request clarification if the issue exposes an ambiguous requirement that cannot be resolved from available context.
7. Re-run the affected extraction and validation steps.

The agent MUST NOT claim that validation passed unless the orchestrator reports a successful result.

### 10.2 Error ownership

| Failure | Expected owner |
|---|---|
| Invalid marker payload authored by agent | Agent |
| Incorrect or stale source anchor | Agent, unless caused by extractor resolution defect |
| Missing or incorrect semantic relationship | Agent |
| Code violates a valid architectural rule | Agent |
| Missing or contradictory requirement | Human/task owner |
| Incorrect GraphQL SDL or Layer Registry | Specification maintainer |
| Extractor produces incorrect graph facts | GraphKoda maintainer |
| Cypher validation rule is defective | Validator maintainer |
| Compiler or test failure caused by implementation | Agent |

The orchestrator should return actionable, addressable issues and avoid asking the agent to repair infrastructure defects.

## 11. Provenance and truth status

Keep these concepts distinct:

- `ASSERTED` — declared by the agent or developer;
- `INFERRED` — derived by a deterministic extractor;
- `OBSERVED` — obtained from runtime or external observation;
- `VERIFIED` — supported by a successful validation or verification process.

An assertion MUST NOT automatically become verified because it was successfully parsed or inserted into Neo4j.

Validation outcomes MUST distinguish at least:

- `PASSED`
- `FAILED`
- `INCONCLUSIVE`
- `SKIPPED`

An unverified assertion is not necessarily false. A failed validation is not necessarily a code defect; inspect the rule and evidence.

## 12. Required completion report

At the end of a task, report:

1. Files created or modified.
2. Semantic nodes and edges added, updated or removed.
3. Existing IDs reused.
4. Extraction result and affected graph layers.
5. Validation result, including failed, inconclusive and skipped rules.
6. Remaining unverified assertions or unresolved issues.

Do not report a graph element as extracted merely because a marker was written. Do not report a semantic assertion as verified merely because it exists in the graph.

## 13. Non-negotiable rules

1. Consult the linked GraphQL SDL and the registered Layer Registry.
2. Use stable, addressable semantic IDs.
3. Anchor source-backed declarations to resolvable source elements.
4. Mark semantic information, not facts already deterministically extractable.
5. Store all layers in one canonical graph.
6. Preserve provenance and distinguish assertion from verification.
7. Treat validation feedback as an addressable repair request.
8. Never silently invent schema vocabulary or weaken a validator to make a task pass.

**Core principle:** the agent authors implementation and semantic declarations; GraphKoda extracts the canonical graph; deterministic validators evaluate its structural and semantic constraints; the agent repairs implementation defects using addressable feedback.
