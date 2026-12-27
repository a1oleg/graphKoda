// The orchestrator intentionally keeps its HTTP transport dependency-free.
// This module is the single descriptive contract for that transport: status
// pages, OpenAPI, Swagger UI and coverage tests all consume the same records.

const AREAS = [
  {
    id: 'infrastructure',
    title: 'Infrastructure and ingestion',
    description: 'Raising managed components and creating or replacing the materialized graph. These operations own processes, ports, readiness and the extraction lifecycle.',
  },
  {
    id: 'graph',
    title: 'Graph consumption',
    description: 'Working with an already materialized graph: analysis, annotations, diagrams, functions, phases, features and UI exploration. These operations never start or stop infrastructure.',
  },
  {
    id: 'meta',
    title: 'Documentation and discovery',
    description: 'Entry points, health, operational knowledge and the machine-readable contract itself.',
  },
];

const AREA_BY_TAG = {
  'Infrastructure · Status': 'infrastructure',
  'Infrastructure · Ingestion': 'infrastructure',
  'Infrastructure · macOS Extraction': 'infrastructure',
  'Infrastructure · macOS Neo4j': 'infrastructure',
  'Infrastructure · Services': 'infrastructure',
  'Graph · Analysis': 'graph',
  'Graph · Pattern Extraction': 'graph',
  'Graph · Annotations': 'graph',
  'Graph · Diagrams': 'graph',
  'Graph · Functions': 'graph',
  'Graph · Phases': 'graph',
  'Graph · Features': 'graph',
  'Graph · UI Explorer': 'graph',
  Documentation: 'meta',
};

const TAGS = [
  ['Infrastructure · Status', 'Read-only snapshots of managed processes, ports, readiness and infrastructure.'],
  ['Infrastructure · Ingestion', 'Extraction planning, execution, scoped imports and graph reset; everything that creates or replaces the materialized graph.'],
  ['Infrastructure · macOS Extraction', 'Plan, start, stop and inspect the full Swift function-flow extractor for Telegram macOS. All writes stay in the isolated macOS data root.'],
  ['Infrastructure · macOS Neo4j', 'Inspect the isolated telegram-macos graph database and import the canonical Swift DuckDB/Parquet catalog into it. The web database neo4j is never targeted.'],
  ['Infrastructure · Services', 'Lifecycle actions for local dev, browser, relay, Redis and Neo4j services.'],
  ['Graph · Analysis', 'Derived levels, annotation candidate evidence, unresolved references and external-affector queries over the materialized graph.'],
  ['Graph · Pattern Extraction', 'Deterministic extractor 1.5: pattern/algorithm instances recognized over the existing TypeScript and Swift syntax graphs. Frozen rule library, evidence-backed instances and no LLM call.'],
  ['Graph · Annotations', 'Graph-first annotation storage, resolution and job workflows.'],
  ['Graph · Diagrams', 'draw.io generation and annotation synchronization.'],
  ['Graph · Functions', 'Function-flow graph loading and rendering.'],
  ['Graph · Phases', 'Phase selection, graph loading and rendering.'],
  ['Graph · Features', 'Feature restoration, graph rendering, runtime evidence and repros.'],
  ['Graph · UI Explorer', 'Business-object and UI-surface exploration.'],
  ['Documentation', 'Discovery, health, operational guides and the OpenAPI contract.'],
];

const GROUPS = [
  ['Infrastructure · Status', 'GET', [
    '/api/status/gateway', '/api/status/ordinary-dev-server', '/api/status/neo4j',
    '/api/status/playwright-devops', '/api/status/mocked-dev-server',
    '/api/status/reverse-observation', '/api/status/runtime-ingestion',
    '/api/status/infra-readiness', '/api/status/repro-monitor',
    '/api/status/process-diagnostics', '/api/status/processes',
  ]],
  ['Infrastructure · Ingestion', 'GET', ['/api/extract/plan', '/api/extract/preflight', '/api/extract/status', '/api/extract/stage/status']],
  ['Infrastructure · Ingestion', 'POST', [
    '/api/actions/run-extract', '/api/actions/run-extract-stage', '/api/actions/finalize-extract-stage',
    '/api/actions/import-functions', '/api/actions/stop-extract',
    '/api/actions/reset-graph-database',
  ]],
  ['Infrastructure · macOS Extraction', 'GET', ['/api/macos/extract/plan', '/api/macos/extract/status']],
  ['Infrastructure · macOS Extraction', 'POST', ['/api/actions/macos/run-extract', '/api/actions/macos/stop']],
  ['Infrastructure · macOS Neo4j', 'GET', ['/api/macos/neo4j/status']],
  ['Infrastructure · macOS Neo4j', 'POST', ['/api/actions/macos/import']],
  ['Infrastructure · Services', 'POST', [
    '/api/actions/start-ordinary-dev-server', '/api/actions/stop-ordinary-dev-server',
    '/api/actions/start-mocked-dev-server', '/api/actions/stop-mocked-dev-server',
    '/api/actions/cleanup-mocked-dev-server', '/api/actions/launch-graph-session',
    '/api/actions/stop-graph-session', '/api/actions/start-playwright-session-capture',
    '/api/actions/stop-playwright-session-capture', '/api/actions/ensure-reverse-service',
    '/api/actions/stop-reverse-service', '/api/actions/ensure-reverse-observation-stack',
    '/api/actions/ensure-runtime-ingestion-readiness', '/api/actions/ensure-infra-readiness',
    '/api/actions/start-neo4j', '/api/actions/restart-infra-readiness',
    '/api/actions/restart-orchestrator', '/api/actions/recover-neo4j',
    '/api/actions/repair-runtime-materialization', '/api/actions/cleanup-runtime-ingestion',
  ]],
  ['Graph · Analysis', 'GET', ['/api/graph/ranking/plan', '/api/graph/ranking/preflight', '/api/graph/ranking/status', '/api/graph/extractor-integrity/rules']],
  ['Graph · Analysis', 'GET', ['/api/graph/annotation-inventory/plan', '/api/graph/annotation-inventory/preflight', '/api/graph/annotation-inventory/status', '/api/graph/annotation-inventory/subjects']],
  ['Graph · Analysis', 'POST', ['/api/graph/annotation-inventory/run', '/api/graph/annotation-inventory/recover']],
  ['Graph · Analysis', 'GET', ['/api/graph/annotation-inventory/audit/plan', '/api/graph/annotation-inventory/audit/preflight', '/api/graph/annotation-inventory/audit/status', '/api/graph/annotation-inventory/audit/records']],
  ['Graph · Analysis', 'POST', ['/api/graph/annotation-inventory/audit/run']],
  ['Graph · Analysis', 'POST', ['/api/graph/ranking/run', '/api/graph/ranking/persist', '/api/graph/ranking/recover']],
  ['Graph · Analysis', 'POST', ['/api/graph/external-affectors', '/api/graph/extractor-integrity/check']],
  ['Graph · Pattern Extraction', 'GET', [
    '/api/pattern-extraction/plan', '/api/pattern-extraction/status', '/api/pattern-extraction/library', '/api/pattern-extraction/instances',
  ]],
  ['Graph · Pattern Extraction', 'POST', [
    '/api/actions/pattern-extraction/run', '/api/actions/pattern-extraction/stop',
  ]],
  ['Graph · Annotations', 'GET', [
    '/api/annotations/graphql/schema', '/api/graphql/schema',
    '/api/graph/annotation-profiles', '/api/graph/annotations', '/api/annotation-jobs/{jobId}',
  ]],
  ['Graph · Annotations', 'POST', [
    '/api/annotations/graphql', '/api/graphql',
    '/api/graph/annotations/upsert', '/api/graph/annotations/resolve',
    '/api/graph/annotations/complete', '/api/graph/annotations/workflow/start',
    '/api/graph/annotations/workflow/complete', '/api/annotation-jobs',
    '/api/annotation-jobs/{jobId}/lease-next', '/api/annotation-tasks/{taskId}/complete',
  ]],
  ['Graph · Diagrams', 'POST', ['/api/diagrams/annotations/insert', '/api/diagrams/annotations/update']],
  ['Graph · Functions', 'POST', ['/api/functions/flow-graph', '/api/functions/flow-draw']],
  ['Graph · Phases', 'POST', [
    '/api/phases/get', '/api/phases/path-graph', '/api/phases/path-graph-draw', '/api/phases/swimlane-draw',
  ]],
  ['Graph · Features', 'POST', [
    '/api/features/get', '/api/features/make-repro', '/api/features/path-graph',
    '/api/features/path-graph-draw', '/api/features/draw', '/api/features/runtime-node-logs',
    '/api/features/run-repro',
  ]],
  ['Graph · UI Explorer', 'GET', [
    '/ui-explorer', '/api/ui-explorer/roots', '/api/ui-explorer/top-blocks',
    '/api/ui-explorer/children', '/api/ui-explorer/surface',
    '/api/ui-explorer/affordance-flow', '/api/ui-explorer/object-functions',
    '/api/ui-explorer/objects', '/api/ui-explorer/object-paths',
    '/api/ui-explorer/modal-strict-diagnostics',
  ]],
  ['Documentation', 'GET', [
    '/', '/health', '/api/docs', '/swagger', '/api/openapi.json', '/api/docs/audit',
    '/api/knowledge/orchestrator', '/api/knowledge/restart-orchestrator',
  ]],
];

const DETAILS = {
  'GET /api/pattern-extraction/plan': ['Describe extractor 1.5 composite pattern recognition', 'Returns the deterministic Cypher-native composite recognizer plan for web-ts and macos-swift, the frozen v4 parameterized-template library, primitive role lexicon, topologies and Neo4j graph targets. Extractor 1.5 recognizes only combinations/subgraphs of primitives already present in Neo4j. The promoted role rules require the same receiver root inside one Fn; CFG and receiver-chain templates remain available for candidate search. Atomic system/library calls (map, filter, append, contains and similar) stay base-graph primitives and are never emitted as PatternInstance by this extractor. DuckDB is not used in this stage. Results live in Neo4j as PatternInstance/AlgorithmInstance/DesignPatternInstance, PatternRule and PatternExtractionRun with PRODUCED, INSTANCE_OF, HAS_PATTERN and EVIDENCE relationships. No result files, no LLM.'],
  'GET /api/pattern-extraction/status': ['Inspect pattern extraction status', 'Returns the active/last managed extractor process and the latest graph-resident PatternExtractionRun for both targets from Neo4j (neo4j for web-ts, telegram-macos for macos-swift), including measured counts. Current verified v4 receiver-root runs: web-ts 154 instances over 154 functions; macos-swift 1,283 instances over 1,154 functions. Results are composite Cypher findings only; there are no JSONL or summary files. Query tailLog/tailLines adds a bounded extractor log tail. Read-only.'],
  'GET /api/pattern-extraction/library': ['Read the composite pattern library', 'Returns the frozen graphKoda.pattern-library 4.0.0: primitive role lexicon, topologies and 7 composite rule declarations. Role rules require all required roles to share one receiver root inside one Fn (same_receiver_root); separate receiver-write and nested-spread templates keep their structural constraints. Each rule references a parameterized Cypher template, required roles or params, target languages, components and detector neo4j_cypher_subgraph. Rules combine existing graph primitives into subgraphs; no atomic collection calls and no generated expected-instance list are present. Each instance records the matching rule id, primitive roles and evidence node stable IDs.'],
  'GET /api/pattern-extraction/instances': ['Read recognized pattern instances', 'Bounded read directly from the Neo4j result graph: PatternExtractionRun -[:PRODUCED]-> PatternInstance with AlgorithmInstance/DesignPatternInstance additional labels. target is required (web-ts or macos-swift); optional patternId, category, fnStableId filter nodes; limit is 1..500 (default 50) and offset is nonnegative. Every item includes patternId/category, scope function, roles (rolesJson), ruleId, evidenceIds and source evidence obtained through EVIDENCE relationships. This endpoint is read-only and never reads JSONL.'],
  'POST /api/actions/pattern-extraction/run': ['Run extractor 1.5 composite Cypher subgraph recognition', 'Starts the deterministic Python orchestrator as a single managed background process for all or one of web-ts/macos-swift. It instantiates the v4 receiver-root constrained Cypher templates directly against primitives already in Neo4j and writes only composite results: PatternInstance (+AlgorithmInstance or DesignPatternInstance), PatternRule and PatternExtractionRun, with PRODUCED/INSTANCE_OF/HAS_PATTERN/EVIDENCE relationships. No DuckDB, no LLM, no result files, no graph re-extraction and no atomic system/library-call instances. The previous pattern subgraph for the target is replaced idempotently; source syntax nodes are not modified. Returns 409 while another pattern run is active; 404 when the library is missing.'],
  'POST /api/actions/pattern-extraction/stop': ['Stop active pattern extraction', 'Stops the process tree of the active managed extractor 1.5 run (taskkill /T on Windows, process-group SIGTERM on POSIX). Idempotent; does not delete the completed graph pattern subgraph. Rerunning the extractor replaces that target subgraph.'],
  'GET /api/graph/extractor-integrity/rules': ['List abstract extractor integrity rules', 'Returns graph-only Cypher checks for extractor/model correctness and the step-integrity obligations that remain unknown. No diagram, renderer or layout input participates.'],
  'POST /api/graph/extractor-integrity/check': ['Check extractor integrity in the graph', 'Runs read-only abstract Cypher checks over the materialized source graph: primitive contracts, assignment producer/write/target evidence, flow-block boundaries and parent references, receiver occurrences, method proxies, invalid self-edges, missing function owners, execution-owner gaps, syntax-kind metadata loss, provenance links/checkout drift and argument metadata. Optional fnStableId scopes the checks to one function; no diagram is required.'],
  'GET /api/graph/annotation-inventory/plan': ['Describe annotation inventory', 'Versioned candidate rules, evidence and limitations. Not a certified annotation generation queue.'],
  'GET /api/graph/annotation-inventory/preflight': ['Check inventory readiness', 'Checks the configured extraction snapshot, Python runtime and managed-operation conflicts.'],
  'GET /api/graph/annotation-inventory/status': ['Read inventory status', 'Persistent run state and summary; defaults to latest inventory, separately from ranking.'],
  'GET /api/graph/annotation-inventory/subjects': ['Read annotation candidate evidence', 'Filter by stableId or mode; bounded pagination includes body targets, ownership and original-reference evidence.'],
  'POST /api/graph/annotation-inventory/run': ['Inventory annotation candidates', 'Asynchronous whole-snapshot checks and persisted candidate markings in Parquet. No generation, re-extraction or Neo4j mutation.'],
  'POST /api/graph/annotation-inventory/recover': ['Recover interrupted graph analysis', 'Shared ranking/inventory lock is released only after recorded processes are no longer running.'],
  'GET /api/graph/annotation-inventory/audit/plan': ['Describe unresolved-reference audit', 'Actual AST/checker evidence, source-identity validation; no graph writes or generation.'],
  'GET /api/graph/annotation-inventory/audit/preflight': ['Check reference audit readiness', 'Existing matching snapshot/inventory under checks, Node dependencies and shared-operation lock.'],
  'GET /api/graph/annotation-inventory/audit/status': ['Read reference audit status', 'Persistent worker state and compact classification summary.'],
  'GET /api/graph/annotation-inventory/audit/records': ['Read unresolved-reference evidence', 'Bounded records filtered by category or stableId.'],
  'POST /api/graph/annotation-inventory/audit/run': ['Audit unresolved references', 'Asynchronous AST/checker classification with persisted evidence. Accepts snapshot and optional inventoryRunId.'],
  'GET /api/graph/ranking/plan': ['Describe graph ranking', 'Individual and SCC component levels, configured Parquet snapshot and output paths. No re-extraction.'],
  'GET /api/graph/ranking/preflight': ['Check graph ranking readiness', 'Checks Python dependencies, snapshot files and managed-operation conflicts. Publication performs full Neo4j snapshot validation.'],
  'GET /api/graph/ranking/status': ['Read ranking progress', 'Persistent run state, latest progress and summary by runId; omitted runId selects active or latest run.'],
  'POST /api/graph/ranking/run': ['Calculate graph levels', 'Asynchronous calculation of individual and cyclic-component levels from configured Parquet. Returns 202 and runId; no Neo4j writes.'],
  'POST /api/graph/ranking/persist': ['Publish graph levels', 'Asynchronous publication of a completed run to local Neo4j after matching stable IDs and extraction provenance. Does not change source relationships or annotations.'],
  'POST /api/graph/ranking/recover': ['Recover interrupted ranking', 'Releases an orphaned lock only after both recorded processes are no longer running. Does not declare partial publication complete.'],
  'GET /api/graphql/schema': ['Read the shared GraphQL schema', 'Annotation plans, semantic entities and registered presentation views share stableId identities.'],
  'POST /api/graphql': ['Query semantics or execute a presentation', 'GraphQL query, variables and operationName. Presentation mutations validate and execute ordered UI steps; annotation mutations retain their existing workflow semantics.'],
  'GET /': ['Discover the orchestrator', 'Returns stable entry points and the normal local runbook.'],
  'GET /health': ['Check Neo4j-backed health', 'Verifies both the HTTP process and its configured Neo4j connection.'],
  'GET /api/docs': ['Open Swagger UI', 'Interactive Swagger UI generated from the live orchestrator contract.'],
  'GET /swagger': ['Open the Swagger UI alias', 'Compatibility alias for /api/docs.'],
  'GET /api/openapi.json': ['Read the OpenAPI document', 'Returns the OpenAPI 3.1 document used by Swagger UI.'],
  'GET /api/docs/audit': ['Audit the HTTP contract', 'Summarizes API areas, route groups, aliases, destructive actions and contract coverage.'],
  'GET /api/status/gateway': ['Inspect the orchestrator', 'Returns process identity, uptime, route catalog and extraction status.'],
  'GET /api/status/process-diagnostics': ['Inspect managed processes', 'Aggregates process ownership, ports, readiness and bounded log tails.'],
  'GET /api/status/processes': ['Inspect managed processes (legacy alias)', 'Deprecated compatibility alias for /api/status/process-diagnostics.'],
  'GET /api/extract/preflight': ['Check extraction readiness', 'Validates tooling and Neo4j without starting an extraction.'],
  'GET /api/macos/extract/plan': ['Describe macOS Swift extraction', 'Returns the isolated macOS extractor plan: source checkout, data root, DuckDB/Parquet paths, Neo4j database telegram-macos, default scope and limits, persisted full-run summary and validation. The latest run covers 10,844 production Swift files (173,855,317 bytes); after incremental overlays the catalog has 3,613,115 canonical nodes and 12,382,193 canonical relationships, including 1,427 SwiftModule nodes, 4,022 SwiftGenericParameter nodes, 1,771 SwiftGenericSignature nodes, 39,608 SwiftGenericTypeUse nodes, 1,581 SwiftGenericConstraint nodes, 7,757 SwiftOverloadGroup nodes, 6 compiler-typechecked SwiftSemanticCheck nodes (49 SEMANTIC_CALL_TARGET edges, 357 SEMANTIC_MEMBER_TARGET edges; Swift 5.10 + Swift 6.2), the module/import graph, defer-aware CFG, callback points-to/container relations, syntactic overload candidate sets, and a conservative cross-file type-member index. Full emitter run took about 64m27s. Read-only; web graph assets are never involved.'],
  'GET /api/macos/extract/status': ['Inspect macOS Swift extraction status', 'Returns the active or last managed macOS extraction/import run, artifact existence and sizes, persisted Swift extraction summary, validation result and optional bounded log tail. Query tailLog includes the last 24 KB; tailLines selects the last 1..200 lines and implies tailLog. The verified catalog has 3,613,115 canonical nodes and 12,382,193 relationships after CFG + value/callback/effect + property-read + module-graph + generic + callback-points-to/container + dynamic-target + overload overlays; validation.json reports ok:true. Read-only.'],
  'POST /api/actions/macos/run-extract': ['Start macOS Swift extraction', 'Starts the full native tree-sitter Swift extractor in a managed background process for C:/GitHub/telegram-macos. Default scope is production Swift across Telegram-Mac, packages (including packages/Loom) and initialized submodules/telegram-ios; Tests and Generated paths are excluded unless includeTests/includeGenerated are true. All outputs go only to the isolated macOS data root (DuckDB, Parquet, summary). Returns 409 while another macOS operation is active; never touches the Telegram web DuckDB or Neo4j database neo4j.'],
  'POST /api/actions/macos/stop': ['Stop active macOS extraction or import', 'Stops the process tree of the active managed macOS extraction or Neo4j import (taskkill /T on Windows, process group SIGTERM on POSIX) and returns stopped, stoppedPids and the last run. Idempotent no-op when nothing is active. Does not delete partial artifacts or database contents; rerun extraction/import for a clean rebuild.'],
  'GET /api/macos/neo4j/status': ['Inspect isolated macOS Neo4j graph', 'Reads the isolated database telegram-macos through the orchestrator Neo4j driver: online state, total node/relationship counts, ExtractionProvenance and the latest GraphImportRun. Current verified graph after CFG, value/callback/effect, property-read, module-graph, generic, callback-points-to/container, dynamic-target, overload, and composite-pattern overlays: 3,614,407 nodes and 12,390,099 relationships. The latest full catalog import measured 2352.1 s; incremental overlays are applied after import. The web database neo4j is neither queried nor modified.'],
  'POST /api/actions/macos/import': ['Import macOS catalog into isolated Neo4j', 'Starts the managed importer for the existing canonical macOS DuckDB/Parquet catalog through dev/neo4j/macosGraph.mjs. The target is only database telegram-macos; the wrapper rejects neo4j and system. batchSize controls rows per Neo4j transaction (default 100000, allowed 1000..500000). Returns 404 when the catalog is missing and 409 when another macOS operation is active. Replaces only telegram-macos; the latest measured full import took 2352.1 s and left the web database neo4j unchanged.'],
  'GET /api/extract/stage/status': ['Inspect staged extraction and finalization', 'Returns configured staging and Parquet paths, file existence and sizes, the last extraction provenance id, the last staged-operation run and whether the stage is ready to finalize. The default full import now runs extraction in a child process, exits it, and finalizes DuckDB in a fresh process. Measurements (dev/rustExtractorPilot.md): on the 2026-12-19 Telegram corpus (2,694,660 raw entities, 5,200,650 raw relationships) extraction took 841.99 s, handoff 13.927 s and fresh finalization 81.57 s; total stageSeconds was 937.899 s. Finalization inside the extraction Node process took 596.3 s. The resulting 1,807,907 nodes and 5,041,450 relationships matched the baseline exactly. Absolute timings vary with host load.'],
  'POST /api/actions/import-functions': ['Import selected functions', 'Runs append-only scoped extraction for explicit function stable IDs.'],
  'POST /api/actions/run-extract': ['Start graph extraction', 'Starts the managed full importer, including Neo4j load. Full imports now isolate DuckDB finalization in a fresh process: the extraction child exits before the lightweight parent finalizes the stage. On the 2026-12-19 Telegram run this gave stageSeconds=937.899 s (extraction 841.99 s + handoff 13.927 s + fresh finalization ~81.57 s) versus 596.3 s for in-process finalization alone; catalogs matched with 1,807,907 nodes and 5,041,450 relationships. Full imports persist stage timings and a comparison with the previous compatible successful import; retrieve the completed report through GET /api/extract/status. Measurements: dev/rustExtractorPilot.md.'],
  'POST /api/actions/run-extract-stage': ['Extract into the DuckDB staging database', 'Starts full TypeScript extraction with --stage-only. Writes raw_entities/raw_relationships and extraction provenance, then exits without canonicalization, Parquet export or Neo4j writes. Use POST /api/actions/finalize-extract-stage to finish in a fresh process. Measurements (dev/rustExtractorPilot.md): on the 2026-12-19 Telegram corpus (2,694,660 raw entities, 5,200,650 raw relationships), extraction took 841.99 s, handoff 13.927 s under an 8192 MiB Node heap. The Node heap must be about 8 GiB; 4 GiB failed with JavaScript heap out of memory at ~147.5 s.'],
  'POST /api/actions/finalize-extract-stage': ['Finalize a staged extraction in a fresh process', 'Starts --finalize-only over the existing DuckDB staging database and writes canonical Parquet. confirmedProvenanceId may be omitted when the last staged extraction wrote its provenance sidecar. Measurements (dev/rustExtractorPilot.md): on the 2026-12-19 Telegram stage, fresh finalization took 81.57 s and 95.494 s including handoff, versus 596.3 s for finalization in the extraction Node process. The resulting 1,807,907 nodes and 5,041,450 relationships matched the baseline exactly (EXCEPT ALL = 0 in both directions). Defaults give DuckDB up to 10 GB and 12 threads computed from host RAM/CPU; override with GRAPH_EXTRACT_DUCKDB_MEMORY_LIMIT and GRAPH_EXTRACT_DUCKDB_THREADS.'],
  'POST /api/actions/stop-extract': ['Stop the active extraction operation', 'Stops the managed full import, staged extraction, or stage finalization process tree and refreshes status.'],
  'GET /api/extract/status': ['Inspect extraction and performance', 'Returns active/last run state and the latest persisted performance report, including stage deltas, graph volume changes and observed slowdowns. Performance history survives orchestrator restart.'],
  'POST /api/graph/annotations/resolve': ['Resolve an annotation DAG', 'Builds typed bottom-up annotation context without requiring generation in the request.'],
  'POST /api/annotation-jobs': ['Start an annotation job', 'Creates or reuses a persistent bottom-up annotation workflow.'],
  'POST /api/actions/reset-graph-database': ['Reset the graph database', 'Deletes all graph data only when the explicit confirmation token is supplied.'],
  'POST /api/features/run-repro': ['Run a feature repro', 'Ensures infrastructure, runs a feature scenario and returns runtime logging identity.'],
  'POST /api/functions/flow-draw': ['Render a function-flow diagram', 'Builds a draw.io document for a selected function flow.'],
};

const ALIASES = {
  'GET /swagger': '/api/docs',
  'GET /api/status/processes': '/api/status/process-diagnostics',
};

const DESTRUCTIVE = new Set([
  'POST /api/actions/reset-graph-database',
  'POST /api/actions/cleanup-runtime-ingestion',
  'POST /api/actions/cleanup-mocked-dev-server',
]);

const BODY_SCHEMA_BY_KEY = {
  'POST /api/graph/extractor-integrity/check': 'ExtractorIntegrityCheckRequest',
  'POST /api/graph/annotation-inventory/audit/run': 'ReferenceAuditRequest',
  'POST /api/graph/ranking/persist': 'RankingRunRequest',
  'POST /api/actions/import-functions': 'ScopedFunctionImportRequest',
  'POST /api/actions/run-extract-stage': 'ExtractStageRequest',
  'POST /api/actions/finalize-extract-stage': 'FinalizeExtractStageRequest',
  'POST /api/actions/macos/run-extract': 'MacosExtractRequest',
  'POST /api/actions/macos/import': 'MacosImportRequest',
  'POST /api/actions/pattern-extraction/run': 'PatternExtractionRunRequest',
  'POST /api/actions/reset-graph-database': 'GraphResetRequest',
  'POST /api/graph/annotations/resolve': 'AnnotationResolveRequest',
  'POST /api/graph/annotations/workflow/start': 'AnnotationWorkflowRequest',
  'POST /api/annotation-jobs': 'AnnotationWorkflowRequest',
  'POST /api/functions/flow-graph': 'FunctionFlowRequest',
  'POST /api/functions/flow-draw': 'FunctionFlowRequest',
  'POST /api/features/get': 'FeatureSelectionRequest',
  'POST /api/features/path-graph': 'FeatureSelectionRequest',
  'POST /api/features/path-graph-draw': 'FeatureSelectionRequest',
};

const QUERY_PARAMETERS = {
  '/api/graph/annotation-inventory/audit/preflight': [
    ['snapshot', 'string', false, 'Existing snapshot directory under configured checks; defaults to streaming.'],
    ['inventoryRunId', 'string', false, 'Completed inventory UUID for this snapshot; otherwise snapshot/inventory.'],
  ],
  '/api/graph/annotation-inventory/audit/status': [['runId', 'string', false, 'Audit UUID; defaults to latest audit.']],
  '/api/graph/annotation-inventory/audit/records': [
    ['runId', 'string', false, 'Completed audit UUID; defaults to latest audit.'],
    ['category', 'string', false, 'Exact category from audit plan.'],
    ['stableId', 'string', false, 'Exact graph entity stable ID.'],
    ['limit', 'integer', false, 'Page size 1..200; default 50.'],
    ['offset', 'integer', false, 'Nonnegative offset; default 0.'],
  ],
  '/api/graph/annotation-inventory/status': [['runId', 'string', false, 'Inventory UUID; defaults to latest inventory.']],
  '/api/graph/annotation-inventory/subjects': [
    ['runId', 'string', false, 'Completed inventory UUID; defaults to latest inventory.'],
    ['stableId', 'string', false, 'Exact entity stable ID.'],
    ['mode', 'string', false, 'standalone, inline, reference or unresolved.'],
    ['limit', 'integer', false, 'Page size 1..200; default 50.'],
    ['offset', 'integer', false, 'Nonnegative offset; default 0.'],
  ],
  '/api/graph/ranking/status': [['runId', 'string', false, 'Ranking run UUID; defaults to active or latest run.']],
  '/api/status/gateway': [['tailLog', 'boolean', false, 'Include the current extraction log tail.']],
  '/api/status/repro-monitor': [['tailLines', 'integer', false, 'Number of recent log lines, from 1 to 100.']],
  '/api/status/process-diagnostics': [['tailLines', 'integer', false, 'Number of recent log lines, from 1 to 100.']],
  '/api/status/processes': [['tailLines', 'integer', false, 'Number of recent log lines, from 1 to 100.']],
  '/api/extract/status': [['tailLog', 'boolean', false, 'Include the current extraction log tail.']],
  '/api/extract/stage/status': [['tailLog', 'boolean', false, 'Include the current staged extraction/finalization log tail.']],
  '/api/extract/preflight': [['mode', 'string', false, 'Extraction mode; currently func.']],
  '/api/macos/extract/status': [
    ['tailLog', 'boolean', false, 'Include a bounded tail (last 24 KB) of the active/last macOS extraction or import log.'],
    ['tailLines', 'integer', false, 'Include the last 1..200 log lines; implies tailLog. Values outside 1..200 are rejected with 400.'],
  ],
  '/api/pattern-extraction/status': [
    ['tailLog', 'boolean', false, 'Include a bounded tail of the active/last pattern extractor log.'],
    ['tailLines', 'integer', false, 'Include the last 1..200 log lines; implies tailLog.'],
  ],
  '/api/pattern-extraction/instances': [
    ['target', 'string', true, 'Canonical syntax graph: web-ts or macos-swift.'],
    ['patternId', 'string', false, 'Exact recognized pattern/algorithm rule id from the library.'],
    ['category', 'string', false, 'algorithm or design-pattern.'],
    ['fnStableId', 'string', false, 'Exact enclosing function stable id.'],
    ['limit', 'integer', false, 'Page size 1..500; default 50.'],
    ['offset', 'integer', false, 'Nonnegative offset; default 0.'],
  ],
  '/api/graph/annotations': [
    ['stableId', 'string', false, 'Filter annotations by graph stableId.'],
    ['targetStableId', 'string', false, 'Optional target-side stableId.'],
  ],
  '/api/ui-explorer/children': [
    ['surfaceKey', 'string', true, 'Surface whose children are requested.'],
    ['parentSurfaceKey', 'string', false, 'Optional parent surface.'],
  ],
  '/api/ui-explorer/surface': [['surfaceKey', 'string', true, 'Surface to load.']],
  '/api/ui-explorer/affordance-flow': [['affordanceKey', 'string', true, 'Affordance flow to load.']],
  '/api/ui-explorer/object-functions': [
    ['objectKey', 'string', false, 'Business-object key.'], ['familyKey', 'string', false, 'Object-family key.'],
  ],
  '/api/ui-explorer/object-paths': [
    ['objectKey', 'string', false, 'Business-object key.'], ['familyKey', 'string', false, 'Object-family key.'],
  ],
  '/api/ui-explorer/modal-strict-diagnostics': [['objectKey', 'string', false, 'Business-object key.']],
};

function humanizePath(pathname) {
  const tail = pathname.split('/').filter(Boolean).at(-1) || 'orchestrator';
  return tail.replace(/[{}]/g, '').replace(/-/g, ' ');
}

function operationId(method, pathname) {
  const parts = pathname.split('/').filter(Boolean).map((part) => part.replace(/[{}]/g, ''));
  return `${method.toLowerCase()}_${parts.join('_') || 'root'}`.replace(/[^a-zA-Z0-9_]/g, '_');
}

export const ORCHESTRATOR_API_OPERATIONS = Object.freeze(GROUPS.flatMap(([tag, method, paths]) => (
  paths.map((pathname) => {
    const key = `${method} ${pathname}`;
    const [summary, description] = DETAILS[key] || [
      `${method === 'GET' ? 'Read' : 'Run'} ${humanizePath(pathname)}`,
      `${method === 'GET' ? 'Returns' : 'Executes'} the ${humanizePath(pathname)} orchestrator operation.`,
    ];
    return Object.freeze({
      method,
      path: pathname,
      tag,
      area: AREA_BY_TAG[tag],
      operationId: operationId(method, pathname),
      summary,
      description,
      aliasFor: ALIASES[key] || null,
      deprecated: Boolean(ALIASES[key]),
      destructive: DESTRUCTIVE.has(key),
      bodySchema: BODY_SCHEMA_BY_KEY[key] || (method === 'POST' ? 'GenericObject' : null),
      queryParameters: QUERY_PARAMETERS[pathname] || [],
    });
  })
)));

function routeUrl(pathname, baseUrl) {
  const names = [];
  const tokenized = pathname.replace(/\{([^}]+)\}/g, (_match, name) => {
    names.push(name);
    return `__path_parameter_${names.length - 1}__`;
  });
  let result = new URL(tokenized, baseUrl).toString();
  names.forEach((name, index) => {
    result = result.replace(`__path_parameter_${index}__`, `{${name}}`);
  });
  return result;
}

/** Build the human/operator-facing route catalog embedded in gateway status. */
export function buildApiRouteCatalog(baseUrl = 'http://127.0.0.1:8791/') {
  return ORCHESTRATOR_API_OPERATIONS.map((operation) => ({
    method: operation.method,
    path: operation.path,
    url: routeUrl(operation.path, baseUrl),
    area: operation.area,
    tag: operation.tag,
    summary: operation.summary,
    notes: [
      operation.description,
      ...(operation.aliasFor ? [`Deprecated alias for ${operation.aliasFor}.`] : []),
      ...(operation.destructive ? ['Destructive operation; inspect its confirmation contract before calling.'] : []),
    ],
    deprecated: operation.deprecated,
    destructive: operation.destructive,
  }));
}

const schemas = {
  ExtractorIntegrityCheckRequest: { type: 'object', additionalProperties: false,
    properties: {
      fnStableId: { type: 'string', description: 'Optional function stableId; limits nodes by parentFnStableId/stableId.' },
      ruleIds: { type: 'array', items: { type: 'string' }, description: 'Optional subset of executable graph-only rule ids.' },
      source: { type: 'string', default: 'semantic/functionFlowGraph', description: 'Source prefix for graph entities.' },
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 100, description: 'Maximum findings returned.' },
    } },
  ReferenceAuditRequest: { type: 'object', additionalProperties: false,
    properties: {
      snapshot: { type: 'string', description: 'Existing extraction directory within configured checks.' },
      inventoryRunId: { type: 'string', format: 'uuid', description: 'Completed inventory for the same snapshot.' },
    } },
  RankingRunRequest: { type: 'object', required: ['runId'], additionalProperties: false,
    properties: { runId: { type: 'string', format: 'uuid' } } },
  GenericObject: { type: 'object', additionalProperties: true },
  GenericSuccess: {
    type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } }, additionalProperties: true,
  },
  Error: {
    type: 'object', required: ['ok', 'error'], properties: {
      ok: { const: false }, error: { type: 'string' }, stack: { type: 'string' }, cause: {},
    }, additionalProperties: true,
  },
  ScopedFunctionImportRequest: {
    type: 'object', properties: {
      fnStableId: { type: 'string' }, fnStableIds: { type: 'array', items: { type: 'string' } },
      preserveAnnotations: { type: 'boolean', default: true },
    }, anyOf: [{ required: ['fnStableId'] }, { required: ['fnStableIds'] }], additionalProperties: false,
  },
  ExtractStageRequest: {
    type: 'object', additionalProperties: false,
    properties: {
      metadataOnly: { type: 'boolean', default: false, description: 'Write metadata-level raw artifacts only; skip function bodies and semantic reference extraction.' },
    },
  },
  FinalizeExtractStageRequest: {
    type: 'object', additionalProperties: false,
    properties: {
      confirmedProvenanceId: { type: 'string', description: 'Provenance id from GET /api/extract/stage/status; may be omitted when the staged extraction sidecar exists.' },
    },
  },
  MacosExtractRequest: {
    type: 'object', additionalProperties: false,
    properties: {
      includeTests: { type: 'boolean', default: false, description: 'Include Swift files under Tests/tests and *Tests.swift. Default false matches the production scope of the web graph.' },
      includeGenerated: { type: 'boolean', default: false, description: 'Include Generated/generated Swift files. Default false.' },
      subpaths: {
        type: 'array', items: { type: 'string', minLength: 1 },
        description: 'Optional repo-relative path prefixes (for example packages/Loom or a single .swift file). Backslashes are normalized; absolute paths and parent traversal are rejected.',
      },
      limitFiles: { type: 'integer', minimum: 1, maximum: 100000, description: 'Optional debug cap on selected Swift files. Omit for the full production extraction.' },
    },
  },
  MacosImportRequest: {
    type: 'object', additionalProperties: false,
    properties: {
      batchSize: { type: 'integer', minimum: 1000, maximum: 500000, default: 100000, description: 'Rows per Neo4j transaction for the isolated telegram-macos import.' },
    },
  },
  PatternExtractionRunRequest: {
    type: 'object', additionalProperties: false,
    properties: {
      target: {
        type: 'string', enum: ['all', 'web-ts', 'macos-swift'], default: 'all',
        description: 'Canonical syntax graph(s) to scan with the frozen pattern library. Default all.',
      },
    },
  },
  GraphResetRequest: {
    type: 'object', required: ['confirm'], properties: { confirm: { const: 'RESET_GRAPH' } }, additionalProperties: false,
  },
  AnnotationResolveRequest: {
    type: 'object', required: ['stableId'], properties: {
      stableId: { type: 'string' }, maxDepth: { type: 'integer', minimum: 0 }, persist: { type: 'boolean', default: true },
      refreshMode: { type: 'string', enum: ['reuse', 'root', 'subtree'], default: 'reuse' },
      atStableId: { type: 'string' }, atOperationIndex: { type: 'integer' },
    }, additionalProperties: true,
  },
  AnnotationWorkflowRequest: {
    allOf: [{ $ref: '#/components/schemas/AnnotationResolveRequest' }, {
      type: 'object', properties: { leaseTask: { type: 'boolean', default: true }, clientContext: { type: 'object' } },
    }],
  },
  FunctionFlowRequest: {
    type: 'object', required: ['fnStableId'], properties: {
      fnStableId: { type: 'string' }, rangeStart: { type: 'integer' }, rangeEnd: { type: 'integer' },
      outputPath: { type: 'string' }, includeAnnotations: { type: 'boolean' },
    }, additionalProperties: true,
  },
  FeatureSelectionRequest: {
    type: 'object', properties: {
      name: { type: 'string' }, headStableId: { type: 'string' },
      tailStableIds: { type: 'array', items: { type: 'string' } }, jsonPath: { type: 'string' },
    }, additionalProperties: true,
  },
};

function pathParameters(pathname) {
  return [...pathname.matchAll(/\{([^}]+)\}/g)].map((match) => ({
    name: match[1], in: 'path', required: true, description: `${match[1]} path identifier.`, schema: { type: 'string' },
  }));
}

function openApiOperation(operation) {
  const parameters = [
    ...pathParameters(operation.path),
    ...operation.queryParameters.map(([name, type, required, description]) => ({
      name, in: 'query', required, description, schema: { type },
    })),
  ];
  return {
    tags: [operation.tag],
    'x-api-area': operation.area,
    operationId: operation.operationId,
    summary: operation.summary,
    description: `${operation.description}${operation.destructive ? '\n\n**Destructive operation.**' : ''}`,
    deprecated: operation.deprecated || undefined,
    parameters: parameters.length ? parameters : undefined,
    requestBody: operation.bodySchema ? {
      required: false,
      content: { 'application/json': { schema: { $ref: `#/components/schemas/${operation.bodySchema}` } } },
    } : undefined,
    responses: {
      ...(['/api/graph/ranking/', '/api/graph/annotation-inventory/'].some(prefix => operation.path.startsWith(prefix)) ? {
        202: { description: 'Asynchronous job accepted; poll status with returned runId.' },
        409: { description: 'Operation conflict or prerequisites not satisfied.' },
      } : {}),
      ...(['/api/actions/run-extract-stage', '/api/actions/finalize-extract-stage'].includes(operation.path) ? {
        409: { description: 'Another extraction/finalization operation is active.' },
      } : {}),
      ...(['/api/actions/macos/run-extract', '/api/actions/macos/import'].includes(operation.path) ? {
        409: { description: 'Another macOS extraction/import operation is active.' },
      } : {}),
      ...(operation.path.startsWith('/api/actions/pattern-extraction/') ? {
        409: { description: 'Another pattern extraction operation is active.' },
      } : {}),
      200: { description: 'Successful orchestrator response.', content: { 'application/json': { schema: { $ref: '#/components/schemas/GenericSuccess' } } } },
      400: { description: 'Invalid request.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'Route or graph entity not found.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      500: { description: 'Operation failed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  };
}

/** Project the route contract into an OpenAPI 3.1 document for tools and UI. */
export function buildOpenApiDocument(baseUrl = 'http://127.0.0.1:8791/') {
  const paths = {};
  for (const operation of ORCHESTRATOR_API_OPERATIONS) {
    paths[operation.path] ||= {};
    paths[operation.path][operation.method.toLowerCase()] = openApiOperation(operation);
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'graphKoda Graph Orchestrator API',
      version: '1.0.0',
      description: 'Local HTTP control plane for graph extraction, annotation workflows, diagrams, runtime repros and managed development services. Infrastructure and graph-ingestion operations are kept apart from graph-consumption operations; every operation declares its area.',
    },
    servers: [{ url: new URL('/', baseUrl).toString().replace(/\/$/, ''), description: 'Current orchestrator process' }],
    tags: TAGS.map(([name, description]) => ({ name, description, 'x-api-area': AREA_BY_TAG[name] })),
    'x-api-areas': AREAS.map(({ id, title, description }) => ({ id, title, description })),
    'x-tagGroups': AREAS.map((area) => ({
      name: area.title,
      tags: TAGS.filter(([name]) => AREA_BY_TAG[name] === area.id).map(([name]) => name),
    })),
    paths,
    components: { schemas },
  };
}

/** Return a small machine-readable review of compatibility and safety markers. */
export function buildApiContractAudit() {
  const byTag = Object.fromEntries(TAGS.map(([tag]) => [tag, 0]));
  const byArea = Object.fromEntries(AREAS.map(({ id }) => [id, 0]));
  ORCHESTRATOR_API_OPERATIONS.forEach((operation) => {
    byTag[operation.tag] += 1;
    byArea[operation.area] += 1;
  });
  return {
    ok: true,
    operationCount: ORCHESTRATOR_API_OPERATIONS.length,
    pathCount: new Set(ORCHESTRATOR_API_OPERATIONS.map((operation) => operation.path)).size,
    byTag,
    byArea,
    areas: AREAS.map(({ id, title, description }) => ({
      id,
      title,
      description,
      tags: TAGS.filter(([tag]) => AREA_BY_TAG[tag] === id).map(([tag]) => tag),
      operationCount: byArea[id],
    })),
    aliases: ORCHESTRATOR_API_OPERATIONS.filter((operation) => operation.aliasFor)
      .map(({ method, path, aliasFor }) => ({ method, path, aliasFor })),
    destructiveOperations: ORCHESTRATOR_API_OPERATIONS.filter((operation) => operation.destructive)
      .map(({ method, path }) => ({ method, path })),
    guarantees: [
      'Every routed HTTP operation is represented in ORCHESTRATOR_API_OPERATIONS.',
      'Every operation belongs to exactly one API area.',
      'Swagger UI, OpenAPI JSON and the gateway route catalog use the same contract.',
      'A source-level coverage test detects undocumented router branches.',
    ],
  };
}

/** Render Swagger UI; JavaScript and CSS are served locally by orchestrator.js. */
export function renderSwaggerUi(baseUrl = 'http://127.0.0.1:8791/') {
  const specUrl = new URL('/api/openapi.json', baseUrl).pathname;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>graphKoda Graph Orchestrator API</title>
<link rel="stylesheet" href="/api/docs/assets/swagger-ui.css">
<style>body{margin:0;background:#fafafa}.topbar{display:none}</style></head>
<body><div id="swagger-ui"></div>
<script src="/api/docs/assets/swagger-ui-bundle.js"></script>
<script>window.ui=SwaggerUIBundle({url:${JSON.stringify(specUrl)},dom_id:'#swagger-ui',deepLinking:true,displayRequestDuration:true,filter:true,tryItOutEnabled:true});</script>
</body></html>`;
}
