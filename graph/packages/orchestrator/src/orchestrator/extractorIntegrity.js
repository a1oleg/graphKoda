export const EXTRACTOR_INTEGRITY_SOURCE = 'semantic/functionFlowGraph';

const STEP_INTEGRITY_VERSION = 2;

const scope = `
  ($fnStableId IS NULL OR n.parentFnStableId = $fnStableId OR n.stableId = $fnStableId)
  AND n.source = $source
`;

export const EXTRACTOR_INTEGRITY_RULES = [
  {
    id: 'primitive-contract',
    title: 'Execution primitives carry their contract fields',
    description: 'A non-junction Primitive must declare annotationKind, primitive_kind or execution_outcome, runtime_event_kind and instrumentation_strategy. Executable non-structural primitives must also declare instrumentation_phase and instrumentation_target_stable_id.',
    severity: 'error',
    contract: 'COV-001',
    cypher: `
      MATCH (n:Primitive)
      WHERE ${scope} AND NOT n:ExecutionJunction
      WITH n, [
        CASE WHEN n.annotationKind IS NULL OR n.annotationKind <> 'ExecutionPrimitive' THEN 'annotationKind' END,
        CASE WHEN n.primitive_kind IS NULL AND n.execution_outcome IS NULL THEN 'primitive_kind/execution_outcome' END,
        CASE WHEN n.runtime_event_kind IS NULL THEN 'runtime_event_kind' END,
        CASE WHEN n.instrumentation_strategy IS NULL THEN 'instrumentation_strategy' END,
        CASE WHEN n.primitive_kind IS NOT NULL AND n.instrumentation_strategy <> 'structural-only'
          AND n.instrumentation_phase IS NULL THEN 'instrumentation_phase' END,
        CASE WHEN n.primitive_kind IS NOT NULL AND n.instrumentation_strategy <> 'structural-only'
          AND n.instrumentation_target_stable_id IS NULL THEN 'instrumentation_target_stable_id' END
      ] AS fields
      WITH n, [field IN fields WHERE field IS NOT NULL] AS missingFields
      WHERE size(missingFields) > 0
      RETURN n.stableId AS stableId,
        'ExecutionPrimitive is missing required contract fields: ' + reduce(text = '', field IN missingFields | text + field + ' ') AS message,
        {missingFields: missingFields, labels: labels(n)} AS evidence
    `,
  },
  {
    id: 'assignment-flow-contract',
    title: 'Assignments have producer and matching write target',
    description: 'An assign Primitive must carry a producer start, at least one producer end and a container target. It must either be a self-contained producer end or have a direct incoming producer relationship (ASSIGNS_VALUE, YIELDS_VALUE, TRUE or FALSE); an assignment may connect through its materialized call proxy rather than directly from the listed endpoint.',
    severity: 'error',
    contract: 'DATA-001',
    cypher: `
      MATCH (n:Primitive)
      WHERE ${scope} AND n.primitive_kind = 'assign'
      OPTIONAL MATCH (producer)-[producerEdge]->(n)
      WHERE type(producerEdge) IN ['ASSIGNS_VALUE', 'YIELDS_VALUE', 'TRUE', 'FALSE']
      WITH n, count(DISTINCT producer) AS linkedProducers
      WITH n, linkedProducers,
        CASE WHEN n.producer_start_stable_id IS NULL OR n.producer_start_stable_id = ''
          THEN 1 ELSE 0 END AS missingStart,
        CASE WHEN size(coalesce(n.producer_end_stable_ids, [])) = 0
          THEN 1 ELSE 0 END AS missingEnds,
        CASE WHEN n.container_stable_id IS NULL OR n.container_stable_id = ''
          THEN 1 ELSE 0 END AS missingContainer,
        CASE WHEN n.stableId IN coalesce(n.producer_end_stable_ids, [])
          THEN 1 ELSE 0 END AS selfContained
      WHERE missingStart > 0 OR missingEnds > 0 OR missingContainer > 0
        OR (selfContained = 0 AND linkedProducers = 0)
      RETURN n.stableId AS stableId,
        'Assignment lacks producer evidence or its container target.' AS message,
        {linkedProducers: linkedProducers, selfContained: selfContained,
          missingStart: missingStart, missingEnds: missingEnds,
          missingContainer: missingContainer,
          producerStart: n.producer_start_stable_id,
          producerEnds: n.producer_end_stable_ids,
          container: n.container_stable_id} AS evidence
    `,
  },
  {
    id: 'flowblock-contract',
    title: 'Flow blocks have members, boundaries and an owner branch',
    description: 'A FlowBlock must have direct members, non-empty head/tail StableIds that resolve either to a graph node or a function, an existing parent block when declared, and at least one owner branch.',
    severity: 'error',
    contract: 'CON-001',
    cypher: `
      MATCH (n:Flow:Block)
      WHERE ${scope}
      WITH collect(n) AS blocks
      UNWIND blocks AS block
      UNWIND coalesce(block.headStableIds, []) + coalesce(block.tailStableIds, []) AS boundaryId
      WITH blocks, collect(DISTINCT boundaryId) AS boundaryIds
      MATCH (node {source: $source})
      WHERE node.stableId IN boundaryIds
      WITH blocks, collect(DISTINCT node.stableId) AS existingBoundaryIds
      UNWIND blocks AS n
      WITH n, existingBoundaryIds,
        CASE WHEN n.parentFlowBlockStableId IS NULL
          OR EXISTS { MATCH (:Block {stableId: n.parentFlowBlockStableId}) }
          THEN 0 ELSE 1 END AS missingParentCount
      WITH n, missingParentCount,
        [boundaryId IN coalesce(n.headStableIds, []) + coalesce(n.tailStableIds, [])
          WHERE boundaryId IS NOT NULL AND NOT boundaryId IN existingBoundaryIds
        ] AS missingBoundaryIds
      WHERE missingParentCount > 0
        OR size(coalesce(n.headStableIds, [])) = 0
        OR size(coalesce(n.tailStableIds, [])) = 0
        OR size(coalesce(n.ownerBranchStableIds, [])) = 0
        OR size(missingBoundaryIds) > 0
      RETURN n.stableId AS stableId,
        'FlowBlock contract is violated.' AS message,
        {missingParentCount: missingParentCount,
          headCount: size(coalesce(n.headStableIds, [])),
          tailCount: size(coalesce(n.tailStableIds, [])),
          ownerBranchCount: size(coalesce(n.ownerBranchStableIds, [])),
          missingBoundaryIds: missingBoundaryIds} AS evidence
    `,
  },
  {
    id: 'receiver-occurrence-contract',
    title: 'Method receiver occurrences retain source-call identity',
    description: 'A Receiver occurrence with sourceCallStableId must not collapse into its source call, and must connect via ON_RECEIVER to its source call or to a node carrying the same sourceCallStableId.',
    severity: 'error',
    contract: 'OWN-001',
    cypher: `
      MATCH (n:Receiver:Occurrence)
      WHERE ${scope} AND n.sourceCallStableId IS NOT NULL
      OPTIONAL MATCH (source)-[relation:ON_RECEIVER]->(n)
      WITH n, collect(DISTINCT source) AS sources
      WHERE n.stableId = n.sourceCallStableId
        OR NOT any(source IN sources
          WHERE source.stableId = n.sourceCallStableId
            OR source.sourceCallStableId = n.sourceCallStableId)
      RETURN n.stableId AS stableId,
        'Receiver occurrence is collapsed into its call or lacks ON_RECEIVER evidence.' AS message,
        {sourceCallStableId: n.sourceCallStableId, collapsed: n.stableId = n.sourceCallStableId,
          sourceCount: size(sources)} AS evidence
    `,
  },
  {
    id: 'method-proxy-contract',
    title: 'Method visual proxies have one invocation and one receiver',
    description: 'A Method FnVisualProxy must have exactly one incoming INVOKES relationship and exactly one outgoing ON_RECEIVER relationship.',
    severity: 'error',
    contract: 'BND-002',
    cypher: `
      MATCH (n:FnVisualProxy:Method)
      WHERE ${scope}
      OPTIONAL MATCH (caller)-[invoke:INVOKES]->(n)
      WITH n, count(DISTINCT caller) AS invokerCount
      OPTIONAL MATCH (n)-[receiver:ON_RECEIVER]->(receiverNode)
      WITH n, invokerCount, count(DISTINCT receiverNode) AS receiverCount
      WHERE invokerCount <> 1 OR receiverCount <> 1
      RETURN n.stableId AS stableId,
        'Method visual proxy must have exactly one invoker and one receiver.' AS message,
        {invokerCount: invokerCount, receiverCount: receiverCount} AS evidence
    `,
  },
  {
    id: 'semantic-self-edge',
    title: 'Semantic execution edges do not collapse to self-edges',
    description: 'A relationship with primitive-execution/collection-iteration semanticExpansion or structure flowLayer must not have identical endpoints.',
    severity: 'error',
    contract: 'CON-001',
    cypher: `
      MATCH (a)-[r]->(a)
      WHERE a.source = $source
        AND ($fnStableId IS NULL OR a.parentFnStableId = $fnStableId
          OR a.stableId = $fnStableId)
        AND (r.semanticExpansion IN ['collection-iteration', 'primitive-execution']
          OR r.flowLayer = 'structure')
      RETURN a.stableId AS stableId,
        'Semantic/structural self-edge is not valid execution evidence.' AS message,
        {edgeType: type(r), semanticExpansion: r.semanticExpansion, flowLayer: r.flowLayer} AS evidence
    `,
  },
  {
    id: 'function-owner-missing',
    title: 'Owned graph nodes resolve to an existing function',
    description: 'Every source-scoped non-Fn node with parentFnStableId must resolve to an existing Fn node. A missing owner makes ownership and callback scope unverifiable.',
    severity: 'error',
    contract: 'OWN-002',
    cypher: `
      MATCH (n)
      WHERE ${scope} AND NOT n:Fn AND n.parentFnStableId IS NOT NULL
        AND NOT EXISTS { MATCH (:Fn {stableId: n.parentFnStableId}) }
      RETURN n.stableId AS stableId,
        'Owning function is absent from the graph.' AS message,
        {parentFnStableId: n.parentFnStableId, labels: labels(n)} AS evidence
    `,
  },
  {
    id: 'runtime-syntax-kind-missing',
    title: 'Runtime occurrences retain their compiler syntax kind',
    description: 'A source runtime ExecutionOccurrence with source text must retain syntaxKind so independent AST coverage and handler attribution remain possible.',
    severity: 'error',
    contract: 'AST-001',
    cypher: `
      MATCH (n:ExecutionOccurrence)
      WHERE ${scope}
        AND n.syntax IS NOT NULL AND n.syntax <> ''
        AND (n.syntaxKind IS NULL OR n.syntaxKind = '')
      RETURN n.stableId AS stableId,
        'Runtime occurrence lost syntaxKind; AST coverage cannot be attributed.' AS message,
        {syntax: left(n.syntax, 240), labels: labels(n)} AS evidence
    `,
  },
  {
    id: 'provenance-link-missing',
    title: 'Source nodes resolve to extraction provenance',
    description: 'Every source-scoped node with provenance_id must resolve to an ExtractionProvenance record. A missing passport makes source-content compatibility unknown.',
    severity: 'error',
    contract: 'SRC-001',
    cypher: `
      MATCH (n)
      WHERE ${scope} AND n.provenance_id IS NOT NULL
        AND NOT EXISTS { MATCH (:ExtractionProvenance {id: n.provenance_id}) }
      RETURN n.stableId AS stableId,
        'Node provenance_id has no ExtractionProvenance record.' AS message,
        {provenanceId: n.provenance_id, labels: labels(n)} AS evidence
    `,
  },
  {
    id: 'provenance-extractor-checkout-changed',
    title: 'Extraction provenance reports checkout drift',
    description: 'ExtractionProvenance completion_check declares extractor_checkout_changed=true. The graph cannot be treated as produced by one stable extractor checkout.',
    severity: 'unknown',
    contract: 'SRC-001',
    cypher: `
      MATCH (p:ExtractionProvenance)
      WHERE p.completion_check CONTAINS '"extractor_checkout_changed": true'
      RETURN p.id AS stableId,
        'Extractor checkout changed between extraction start and completion.' AS message,
        {sourceRevision: p.source_revision, extractorCommit: p.extractor_commit,
          extractorDirtyFingerprint: p.extractor_dirty_fingerprint,
          completionCheck: p.completion_check} AS evidence
    `,
  },
  {
    id: 'execution-occurrence-owner-missing',
    title: 'Execution occurrences have a direct semantic owner',
    description: 'An ExecutionOccurrence must have parentStepStableId, parentFlowBlockStableId or an incoming HAS_OPERATION edge from a Step. Missing direct ownership leaves execution placement unverifiable.',
    severity: 'error',
    contract: 'OWN-001',
    cypher: `
      MATCH (n:ExecutionOccurrence)
      WHERE ${scope}
        AND n.parentStepStableId IS NULL
        AND n.parentFlowBlockStableId IS NULL
        AND NOT EXISTS { MATCH (:Step)-[:HAS_OPERATION]->(n) }
      RETURN n.stableId AS stableId,
        'ExecutionOccurrence has no direct Step or FlowBlock owner.' AS message,
        {parentFnStableId: n.parentFnStableId, labels: labels(n),
          sourceCallStableId: n.sourceCallStableId} AS evidence
    `,
  },
  {
    id: 'execution-occurrence-owner-ambiguous',
    title: 'Execution occurrences have a single Step owner',
    description: 'An ExecutionOccurrence must not have more than one incoming HAS_OPERATION owner Step.',
    severity: 'error',
    contract: 'OWN-001',
    cypher: `
      MATCH (n:ExecutionOccurrence)
      WHERE ${scope}
      WITH n, [(step:Step)-[:HAS_OPERATION]->(n) | step.stableId] AS owners
      WHERE size(owners) > 1
      RETURN n.stableId AS stableId,
        'ExecutionOccurrence has more than one direct Step owner.' AS message,
        {owners: owners, parentStepStableId: n.parentStepStableId} AS evidence
    `,
  },
  {
    id: 'flowblock-parent-reference-missing',
    title: 'FlowBlock parent references resolve to a block',
    description: 'Every parentFlowBlockStableId must resolve to a materialized Block node. Dangling block ownership breaks structural placement evidence.',
    severity: 'error',
    contract: 'OWN-002',
    cypher: `
      MATCH (n)
      WHERE ${scope} AND n.parentFlowBlockStableId IS NOT NULL
        AND NOT EXISTS { MATCH (:Block {stableId: n.parentFlowBlockStableId}) }
      RETURN n.stableId AS stableId,
        'parentFlowBlockStableId does not resolve to a materialized Block.' AS message,
        {parentFlowBlockStableId: n.parentFlowBlockStableId, labels: labels(n)} AS evidence
    `,
  },
  {
    id: 'argument-edge-metadata-missing',
    title: 'Argument edges retain positional metadata',
    description: 'Every ARG relationship must carry argument_name and argument_index. Without them argument binding and data-role validation are not attributable.',
    severity: 'error',
    contract: 'DATA-001',
    cypher: `
      MATCH (sourceNode)-[r:ARG]->(targetNode)
      WHERE (sourceNode.source = $source OR targetNode.source = $source)
        AND ($fnStableId IS NULL OR sourceNode.parentFnStableId = $fnStableId
          OR targetNode.parentFnStableId = $fnStableId)
        AND (r.argument_name IS NULL OR r.argument_name = ''
          OR r.argument_index IS NULL OR r.argument_index = '')
      RETURN coalesce(sourceNode.stableId, targetNode.stableId) AS stableId,
        'ARG relationship lost argument_name or argument_index.' AS message,
        {argumentName: r.argument_name, argumentIndex: r.argument_index,
          sourceStableId: sourceNode.stableId, targetStableId: targetNode.stableId} AS evidence
    `,
  },
];

const EXTRACTOR_INTEGRITY_OBLIGATIONS = [
  { id: 'SRC-001', level: 'coverage', requirement: 'Source content and graph provenance match; otherwise unknown, not pass.' },
  { id: 'AST-001', level: 'syntax-support', requirement: 'Every AST occurrence has an explicit extraction handler or justified exclusion.' },
  { id: 'COV-001', level: 'coverage', requirement: 'Every expected runtime semantic role maps to graph evidence.' },
  { id: 'COV-002', level: 'coverage', requirement: 'Absorption into a composite entity requires an occurrence-and-role mapping, not range containment alone.' },
  { id: 'COV-003', level: 'coverage', requirement: 'Every expected executable source region maps to a Step or explicit structural owner.' },
  { id: 'CON-001', level: 'connectivity', requirement: 'Every required operation connects to its declared boundary through role-appropriate edges.' },
  { id: 'OWN-001', level: 'ownership', requirement: 'Each execution occurrence has one direct semantic owner.' },
  { id: 'OWN-002', level: 'ownership', requirement: 'Owners exist and ownership is acyclic; contextual duplicates retain lexical origin.' },
  { id: 'EXE-001', level: 'execution', requirement: 'Required evaluation-order constraints have execution-path evidence.' },
  { id: 'EXE-002', level: 'execution', requirement: 'Conditional evaluation, loops and abrupt completion preserve guarded alternatives.' },
  { id: 'DATA-001', level: 'data', requirement: 'Arguments, operands, results and writes have role-specific producer-consumer evidence.' },
  { id: 'BND-001', level: 'boundaries', requirement: 'Every crossing of direct Step ownership has an explicit boundary role.' },
  { id: 'BND-002', level: 'boundaries', requirement: 'Callback definition and callback invocation are distinct.' },
  { id: 'REP-001', level: 'coverage', requirement: 'Unsupported syntax, unavailable evidence and unresolved semantics remain unknown.' },
];

export const EXTRACTOR_INTEGRITY_UNIMPLEMENTED = EXTRACTOR_INTEGRITY_OBLIGATIONS
  .map(rule => ({
    ...rule,
    status: 'unknown',
    executableRules: EXTRACTOR_INTEGRITY_RULES
      .filter(implemented => implemented.contract === rule.id)
      .map(implemented => implemented.id),
  }));

export function getExtractorIntegrityRules() {
  const graphNodes = [
    ...EXTRACTOR_INTEGRITY_UNIMPLEMENTED.map(rule => ({
      id: rule.id,
      type: 'Obligation',
      level: rule.level,
      requirement: rule.requirement,
      status: rule.status,
    })),
    ...EXTRACTOR_INTEGRITY_RULES.map(rule => ({
      id: rule.id,
      type: 'Rule',
      title: rule.title,
      severity: rule.severity,
      contract: rule.contract,
    })),
  ];
  const graphEdges = EXTRACTOR_INTEGRITY_RULES.map(rule => ({
    from: rule.id,
    to: rule.contract,
    type: 'CHECKS_OBLIGATION',
  }));
  return {
    ok: true,
    source: EXTRACTOR_INTEGRITY_SOURCE,
    scope: 'Graph-only extractor/model integrity. No diagram, layout, renderer or visual evidence is used.',
    rules: EXTRACTOR_INTEGRITY_RULES.map(({ id, title, description, severity, contract, cypher }) => ({
      id, title, description, severity, contract, cypher: cypher.trim(),
    })),
    stepIntegrityContract: {
      version: STEP_INTEGRITY_VERSION,
      scope: 'typescript-javascript-step-semantics',
      implementation: 'partially-implemented',
      implementedRules: EXTRACTOR_INTEGRITY_RULES.map(rule => ({ id: rule.id, contract: rule.contract })),
      contractsWithExecutableChecks: [...new Set(EXTRACTOR_INTEGRITY_RULES.map(rule => rule.contract))],
      unknown: EXTRACTOR_INTEGRITY_UNIMPLEMENTED,
    },
    graph: { nodes: graphNodes, edges: graphEdges },
    request: {
      fnStableId: 'Optional function scope: nodes with parentFnStableId/stableId equal to this function.',
      ruleIds: 'Optional subset of executable rule ids.',
      source: 'Source prefix; defaults to semantic/functionFlowGraph.',
      limit: 'Maximum findings returned, 1..500.',
    },
    limitations: [
      'Unsupported syntax inventory, independent AST-to-graph coverage and semantic evaluation-order proof are not implemented; the contract marks them unknown.',
      'These checks establish graph invariants, not universal language coverage or correctness of every extracted operation.',
      'No renderer geometry, DiagramModel or draw.io file is an input to this endpoint.',
    ],
  };
}

export async function runExtractorIntegrityCheck(body = {}, { session } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Request body must be an object.');
  if (!session || typeof session.run !== 'function') throw new Error('Neo4j session is required for extractor integrity checks.');
  const source = typeof body.source === 'string' && body.source.trim()
    ? body.source.trim() : EXTRACTOR_INTEGRITY_SOURCE;
  const fnStableId = typeof body.fnStableId === 'string' && body.fnStableId.trim()
    ? body.fnStableId.trim() : null;
  const limit = Number.isInteger(body.limit) ? Math.min(500, Math.max(1, body.limit)) : 100;
  const requestedRules = Array.isArray(body.ruleIds) ? body.ruleIds : null;
  if (requestedRules) {
    const known = new Set(EXTRACTOR_INTEGRITY_RULES.map(rule => rule.id));
    const unknown = requestedRules.filter(id => !known.has(id));
    if (unknown.length) throw new Error(`Unknown extractor integrity rule(s): ${unknown.join(', ')}`);
  }
  const selectedRules = requestedRules
    ? EXTRACTOR_INTEGRITY_RULES.filter(rule => requestedRules.includes(rule.id))
    : EXTRACTOR_INTEGRITY_RULES;
  const params = { source, fnStableId };
  const findings = [];
  const ruleStats = [];
  for (const rule of selectedRules) {
    const started = Date.now();
    const result = await session.run(rule.cypher, params);
    const ruleFindings = result.records.map(record => ({
      ruleId: rule.id,
      severity: rule.severity,
      kind: 'extractor',
      contract: rule.contract,
      title: rule.title,
      message: record.get('message'),
      stableId: record.get('stableId') || null,
      evidence: record.get('evidence') || {},
    }));
    findings.push(...ruleFindings);
    ruleStats.push({
      ruleId: rule.id, title: rule.title, severity: rule.severity,
      contract: rule.contract, findings: ruleFindings.length, elapsedMs: Date.now() - started,
    });
  }
  return {
    ok: true,
    scope: 'graph-only extractor integrity; no diagram input',
    source,
    fnStableId,
    executedRules: ruleStats,
    totalFindings: findings.length,
    truncated: findings.length > limit,
    limit,
    findings: findings.slice(0, limit),
    stepIntegrityContract: {
      version: STEP_INTEGRITY_VERSION,
      implementation: 'partially-implemented',
      contractsWithExecutableChecks: [...new Set(selectedRules.map(rule => rule.contract))],
      unknownRules: EXTRACTOR_INTEGRITY_UNIMPLEMENTED.map(rule => rule.id),
    },
    limitations: [
      'Findings identify graph invariants that need extractor/model review; they are not a proof that all source syntax was covered.',
      'Unimplemented contract levels remain unknown and are never counted as passing checks.',
      'No diagram, rendered geometry, drawio file or visual judgment participates in these queries.',
    ],
  };
}
