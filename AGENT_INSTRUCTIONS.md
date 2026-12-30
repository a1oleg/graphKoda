# GraphKoda — Agent Instructions

**Contract source:** [`graphkoda.schema.graphql`](./graphkoda.schema.graphql)  
**Audience:** AI coding agents that generate or modify code for GraphKoda-enabled repositories

## 1. Status and authority of this document

This document states the durable, schema-independent principles of working with GraphKoda: the division of responsibility between the agent and the system, the invariants of the canonical graph model, and the rules of the authoring, validation and repair loop. It deliberately names no schema fields, vocabulary values, layer identifiers, rule identifiers, payload examples or schema versions.

The linked schema is the single source of truth for everything schematic: identifiers, vocabularies, payload shapes, the registered core layer catalog and its responsibilities, anchor semantics, provenance and assertion status values, validation vocabulary, task/intent history, checks, tests, observability, infrastructure, context and provider contracts, the API contract and illustrative examples. The registered Layer Registry and validation rule descriptions are authoritative for project-specific and layer-specific extensions.

Read the schema and the registry for the current vocabulary before authoring. Never invent, guess or hard-code vocabulary from memory. Because the schema evolves independently, this document remains valid as written and does not need to change when the schema changes.

## 2. Division of responsibility

GraphKoda connects source code, explicitly declared semantic facts and project evidence into one canonical addressable graph so deterministic validators and the coding agent can evaluate structural, semantic and evidentiary constraints and return addressable feedback.

The coding agent authors:

- implementation source code;
- semantic declarations for information that source code alone cannot establish reliably;
- durable records of project intent: user prompts, meaningful agent comments and decisions, and links to commits and tracker entities.

GraphKoda derives:

- a language-specific syntax graph;
- statically derivable semantic relationships;
- code-graph snapshots and deltas for task results;
- materialized task/intent history, checks, test runs, observability signals and infrastructure references linked to the canonical graph;
- resolution of declarations to source elements;
- ingestion into the one canonical graph;
- validation reports returned as structured feedback.

The agent works graph-first: it requests the needed project context and evidence through the schema, records intent durably, and does not duplicate facts that are deterministically extractable, define vocabulary, or weaken validation.

## 3. System loop

```text
Task / requirements
        |
        v
Coding agent
  |            |
  |            +--> semantic declarations
  +---------------> source code
                        |
                        v
             GraphKoda extraction
               | resolve declaration anchors
               | parse source / extract syntax
               | derive static semantics
                        |
                        v
             One canonical graph
                        |
                        v
             Deterministic validation
               | named, versioned rules
               | graph queries / language-aware checks
                        |
                        v
              Validation report
               | addressable issues and evidence
                        v
             Agent feedback -> repair -> revalidation
```

There is one canonical graph. Syntax nodes, semantic nodes and relationships from different layers coexist in the same graph. Layers are logical classifications and query projections over that graph, not separate physical graphs.

## 4. Core invariants

These statements are declarative invariants; they hold regardless of schema version.

### 4.1 Schema authority

The schema and the registered registry are the only sources of valid vocabulary and payload shape. A value is valid only if it is registered. If a required definition is unavailable, report the missing specification rather than guess.

### 4.2 Stable identity

Every semantic entity has a stable identifier, unique within the repository namespace. Identity is conceptual, never positional. Identifiers survive ordinary refactoring and implementation changes, are reused when the concept already exists, and are never reused for a different concept. Location-based or random identity is never used for an entity with stable conceptual identity.

### 4.3 Source anchoring

Every declaration backed by source has at least one anchor resolving uniquely to a current source element. Anchors are locations, not identities. Paths are repository-relative and normalized; machine-specific absolute paths are not used. A declaration is attached to the element it describes, not to a nearby unrelated element.

### 4.4 Assertion versus verification

A semantic declaration is an assertion, not proof. Extraction and ingestion do not verify an assertion. Provenance, assertion status and validation outcome are distinct concepts whose vocabulary is defined by the schema; the agent preserves those distinctions and does not conflate assertion with evidence. An unverified assertion is not necessarily false; a failed validation is not necessarily a code defect.

### 4.5 One graph, many dimensions

One semantic entity has one node identity even when it participates in several layers. Cross-layer relationships are edges in the same graph. Direction and meaning of relationships are significant, and not all relationships represent calls or control flow. Distinct concepts are not collapsed merely because they share a source anchor. Cycles are valid wherever the registered layer semantics allow them; no layer is assumed to be acyclic.

### 4.6 Layer-scoped semantics

Layer identifiers, node and edge kinds, properties and endpoint constraints come only from the registered catalog. Layer responsibilities guide what is worth declaring; they never authorize inventing vocabulary or treating a syntax construct as a business concept.

### 4.7 Graph-first work

Project context is obtained from the schema as bounded, provenance-tagged context: task intent history, the relevant graph slice, code-graph state, checks, test evidence and, when needed, observability and infrastructure references. The agent requests only the context needed for the current step, respects the context budget and truncation markers, and never treats a stale graph snapshot as current.

Intent history is durable project history, not the last messages of a chat session. Prompts, meaningful agent comments and decisions, and links to commits and tracker entities are recorded through the schema in the configured append-only Intent Store; session references support traceability but do not replace the durable record.

Checks, tests, observability and infrastructure evidence have their own sources of truth and providers. The agent references those sources instead of copying their raw data, distinguishes their evidence from assertions, and never claims an outcome without the corresponding report. Mandatory checks are enforced by server-triggered gates after commits; optional checks may be selected by the agent. Mutating infrastructure actions go through schema-authorized operations with the provider's policy, risk and approval rules.

### 4.8 Durable intent storage

Intent history is stored by the configured Intent Store and materialized into the canonical graph. The default store is a Git-backed append-only journal on a dedicated branch, separate from the code branch: immutable event records with stable identities, content hashes and links to the task, its revisions and Git commits. The journal is the source of truth for intent history; the graph is a rebuildable projection and index over it.

Intent writes are idempotent, never rewrite recorded events, and use optimistic concurrency: a conflicting append reports the current journal head and is retried rather than overwriting another writer's record. The configured branch, journal format and provider are discovered from the schema and registry, never hard-coded. The agent records intent through the schema's semantic handles; technical Git journal handles are used for integration, audit, recovery and explicit journal management, not as the normal authoring path.

The journal stores compact intent records and references. Large payloads, logs, full artifacts and secrets or personal data are not committed there: keep a redacted summary, hash or reference, place restricted content in an access-controlled artifact store, and follow the retention policy. Alternative Intent Store providers (a tracker, external database or service) are permitted behind the same task/intent contract; a tracker may own task metadata while the durable journal records user and agent intent with explicit provenance.

## 5. Authoring semantic declarations

### 5.1 What to declare

Declare only semantics that code alone cannot reliably establish, such as the business or architectural identity of a process, the responsibility of an architectural unit, the meaning of a value or event, lifecycle ownership, intended links between implementation and requirements, contracts not expressed by the type system, and the intended role of external integrations.

Do not declare ordinary syntax: declarations, functions, parameters, expressions, statements, imports, ordinary calls, branches, loops, returns, exception paths, variable reads and writes, static data flow and ordinary type facts are extracted.

Important distinctions: a function call is not automatically a business process; a variable is not automatically a domain state; a network call is not automatically a business event; a type declaration is not proof of an invariant; a test is not proof that a requirement is satisfied; a static dependency is not necessarily a runtime communication path.

### 5.2 Conformance and carrier

Declarations conform to the schema and the registered layer vocabulary. The project's carrier convention (for example a language-appropriate structured comment or a sidecar manifest) determines where the payload lives; the payload must conform either way and resolve unambiguously to the intended source element. Payload examples live in the schema, not here.

### 5.3 Placement and granularity

Place declarations as close as practical to the element they describe. Use the broadest anchor appropriate when the assertion applies to a whole symbol, and a narrower anchor when it applies only to a region. Keep payloads small and reference shared semantic entities instead of repeating descriptions. Declare a relationship once; identical declarations are merged deterministically and conflicting ones are reported.

### 5.4 Incremental change

Before modifying code, inspect existing declarations and identifiers in the affected area and identify architectural units, processes, contracts, events and state models relevant to the task. Preserve identifiers for unchanged entities, update anchors when code moves or is renamed, update relationships when meaning or endpoints change, and remove declarations whose concept no longer exists. Leave no stale anchors or dangling relationships, and do not rewrite unrelated declarations or normalize the whole repository unnecessarily. The extractor reconciles source with the canonical snapshot; the agent keeps declarations semantically accurate.

## 6. Validation and repair loop

Validation is staged and deterministic, progressing from declaration conformance and anchor resolution through graph integrity, registered layer and semantic constraints, to implementation evidence; the schema and registered rules define the stages and vocabulary. Validators are dispatched as named, versioned rules through resolvers that may use graph queries and language-aware checks; the agent consumes the resulting report.

For every returned issue, the agent:

1. Reads its rule identity, severity, affected graph elements, anchors and evidence as structured feedback.
2. Determines whether the issue is attributable to implementation or declarations, or to extraction, schema configuration or the validator.
3. Repairs only what is attributable to the agent's own code or declarations.
4. Does not change code merely to silence a suspected schema, extractor or validator defect, and preserves unrelated identifiers and relationships.
5. Requests clarification when an issue exposes an ambiguous requirement that available context cannot resolve.
6. Re-runs the affected extraction and validation steps.
7. Claims validation passed only when the orchestrator reports success.

The orchestrator returns actionable, addressable issues and does not ask the agent to repair infrastructure defects.

### Ownership boundaries

| Failure | Expected owner |
|---|---|
| Invalid declaration payload authored by the agent | Agent |
| Incorrect or stale source anchor | Agent, unless caused by extractor resolution |
| Missing or incorrect semantic relationship | Agent |
| Code violating a valid architectural rule | Agent |
| Missing or contradictory requirement | Human/task owner |
| Incorrect schema or registry definition | Specification maintainer |
| Extraction producing incorrect graph facts | GraphKoda maintainer |
| Defective validation rule | Validator maintainer |
| Compiler or test failure caused by implementation | Agent |

Provenance, assertion status, severity and validation outcomes use the schema's vocabulary. Ingestion does not upgrade an assertion to verified, and validation results preserve the distinct outcomes and their schema-defined meanings.

## 7. Completion reporting

At the end of a task, report:

1. Files created or modified.
2. Semantic graph elements added, updated or removed.
3. Existing identifiers reused.
4. Extraction result and affected graph layers.
5. Validation result, including rules whose outcome is not a success, by the schema-defined outcome and severity.
6. Remaining unverified assertions or unresolved issues.

Do not report a graph element as extracted merely because a declaration was written, and do not report a semantic assertion as verified merely because it exists in the graph.

## 8. Non-negotiable rules

1. Treat the schema and registered registry as the sole source of vocabulary and payload shape; never invent or silently redefine them.
2. Use stable, addressable semantic identifiers.
3. Anchor source-backed declarations to resolvable source elements.
4. Declare semantic information, not facts already deterministically extractable.
5. Store all layers in one canonical graph.
6. Preserve provenance and distinguish assertion from verification.
7. Treat validation feedback as an addressable repair request.
8. Never weaken a validator to make a task pass.

**Core principle:** the agent authors implementation and semantic declarations; GraphKoda extracts the canonical graph; deterministic validators evaluate its structural and semantic constraints; the agent repairs implementation defects using addressable feedback.
