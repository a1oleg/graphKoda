// ============================================================================
// Business-object criteria — working Cypher probes for the local Neo4j graph.
//
// These queries do NOT modify the graph.
//
// Candidate layers:
//   A) state-write universe — a developer-defined state declaration (state slot)
//      that is the resolved target of at least one StateWrite or RefWrite.
//      Excluded: System / ExternalBoundary declarations and the generic
//      'global' parameter.
//   B) external arrivals — everything that comes from outside (Q0c..Q0j):
//      ExternalBoundary, Parameter and ParameterBinding nodes.
//      Q0j is the union of layer A and layer B.
//
// The predicates are a first graph approximation of the six criteria.
// They return witnesses/booleans, not a final business-object verdict.
// ============================================================================


// ============================================================================
// Q0a. Candidate universe — size
// ============================================================================
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
RETURN count(DISTINCT d) AS candidates,
       count(DISTINCT w) AS writeOperations;


// ============================================================================
// Q0b. Candidate universe — top state slots by number of write operations
// ============================================================================
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH d,
     count(DISTINCT w) AS writeOperations,
     collect(DISTINCT w.name)[0..4] AS lhsForms,
     collect(DISTINCT coalesce(w.repoRelativePath, w.repo_relative_path, w.file_path))[0..3] AS files
RETURN d.stableId AS candidateId,
       d.name AS name,
       writeOperations,
       lhsForms,
       files
ORDER BY writeOperations DESC
LIMIT 20;


// ============================================================================
// Q0c..Q0j. EXTERNAL ARRIVALS — the "comes from outside" layer
//
// Included:
//   * ExternalBoundary — external declarations/contracts and the few real
//     external host calls/values that TypeScript left outside developer code.
//   * Parameter — values received by functions/methods from their callers.
//   * ParameterBinding — destructured fields of an incoming parameter.
//
// Call-site argument occurrences (ArgumentValue, 95501) are not separate
// candidate identities and are not included here.
// Overlap is counted once by precedence:
//   ParameterBinding > Parameter > ExternalBoundary.
// ============================================================================

// Q0c. External arrivals — size
MATCH (n)
WHERE n:ExternalBoundary OR n:Parameter OR n:ParameterBinding
RETURN count(*) AS externalArrivalCandidates;

// Q0d. External arrivals — categories (overlap resolved by precedence)
MATCH (n)
WHERE n:ExternalBoundary OR n:Parameter OR n:ParameterBinding
RETURN CASE
         WHEN n:ParameterBinding THEN 'ParameterBinding'
         WHEN n:Parameter THEN 'Parameter'
         ELSE 'ExternalBoundary'
       END AS category,
       count(*) AS candidates
ORDER BY candidates DESC;

// Q0e. ExternalBoundary — composition (a node may carry several labels)
MATCH (n:ExternalBoundary)
RETURN count(*) AS total,
       count(CASE WHEN n:ExternalDeclaration THEN 1 END) AS externalDeclarations,
       count(CASE WHEN n:TypeDeclaration THEN 1 END) AS typeDeclarations,
       count(CASE WHEN n:Parameter THEN 1 END) AS parameterDeclarations,
       count(CASE WHEN n:ValueDeclaration THEN 1 END) AS valueDeclarations,
       count(CASE WHEN n:MemberDeclaration THEN 1 END) AS memberDeclarations,
       count(CASE WHEN n:MergedSymbol THEN 1 END) AS mergedSymbols,
       count(CASE WHEN n:Call THEN 1 END) AS calls,
       count(CASE WHEN n:Value THEN 1 END) AS valueNodes;

// Q0f. ExternalBoundary — top source modules
MATCH (n:ExternalBoundary)
RETURN coalesce(n.repoRelativePath, n.file_path, n.repo_relative_path) AS sourceFile,
       count(*) AS boundaryNodes
ORDER BY boundaryNodes DESC
LIMIT 15;

// Q0g. Incoming function parameters — coverage
MATCH (p:Parameter)
RETURN count(*) AS parameters,
       count(CASE WHEN EXISTS { MATCH (:FunctionImplementation)-[:HAS_PARAMETER]->(p) } THEN 1 END) AS functionParameters,
       count(CASE WHEN EXISTS { MATCH ()-[:BINDS_TO_PARAMETER]->(p) } THEN 1 END) AS parametersWithCallBindings;

// Q0h. Incoming parameters typed as ApiUser, ApiChat, ApiMessage
MATCH (p:Parameter)-[:TYPED_AS]->(t:TypeDeclaration)
WHERE t.name IN ['ApiUser', 'ApiChat', 'ApiMessage']
RETURN t.name AS typeName,
       count(DISTINCT p) AS parameters,
       collect(DISTINCT p.name)[0..8] AS parameterNames
ORDER BY parameters DESC;

// Q0i. Example: what arrives into the login functions
MATCH (f:FunctionImplementation)-[:HAS_PARAMETER]->(p:Parameter)
WHERE f.stableId IN [
  'src/lib/gramjs/client/auth.ts:52:7:68:1',
  'src/api/gramjs/methods/client.ts:438:7:458:1',
  'src/api/gramjs/methods/auth.ts:109:7:115:1',
  'src/global/actions/apiUpdaters/initial.ts:311:0:323:1'
]
RETURN f.name AS functionName,
       p.name AS parameter,
       p.syntax AS syntax,
       p.stableId AS parameterId
ORDER BY functionName, parameterId;

// Q0j. Expanded universe = state-write candidates ∪ external arrivals
CALL {
  MATCH (n)
  WHERE n:ExternalBoundary OR n:Parameter OR n:ParameterBinding
  RETURN id(n) AS nodeId
  UNION
  MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
  WHERE (w:StateWrite OR w:RefWrite)
    AND NOT d:System
    AND NOT d:ExternalBoundary
    AND d.name <> 'global'
  RETURN id(d) AS nodeId
}
RETURN count(*) AS expandedUniverse;


// ============================================================================
// 1. USER INTERACTION
// Graph approximation: the candidate value is rendered by a
// ComponentConstruction (RENDERS_VALUE) or reaches a JSX property value
// (JsxPropertyValue) within at most 2 data hops.
//
// Limit: the handler function indirection (onClick={handler} -> body) is not
// followed here — this first probe measures observable/rendered values.
// ============================================================================

// 1a. Count
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
WITH d,
     EXISTS {
       MATCH (cc:ComponentConstruction)-[:RENDERS_VALUE]->(v)
       MATCH (v)-[:CONSUMES_VALUE|USES_REFERENCE|USES_MEMBER_REFERENCE|VALUE_FROM|READS_FROM|EVAL*1..2]->(ref)
       MATCH (ref)-[:RESOLVES_TO]->(d)
     } AS rendered,
     EXISTS {
       MATCH (p:JsxPropertyValue)-[:VALUE_FROM|CONSUMES_VALUE|USES_REFERENCE|USES_MEMBER_REFERENCE|READS_FROM|EVAL*1..2]->(ref)
       MATCH (ref)-[:RESOLVES_TO]->(d)
     } AS jsxProp
WHERE rendered OR jsxProp
RETURN count(*) AS uiCandidates,
       sum(CASE WHEN rendered THEN 1 ELSE 0 END) AS renderedCandidates,
       sum(CASE WHEN jsxProp THEN 1 ELSE 0 END) AS jsxPropCandidates;

// 1b. Candidate rows
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
WITH d,
     EXISTS {
       MATCH (cc:ComponentConstruction)-[:RENDERS_VALUE]->(v)
       MATCH (v)-[:CONSUMES_VALUE|USES_REFERENCE|USES_MEMBER_REFERENCE|VALUE_FROM|READS_FROM|EVAL*1..2]->(ref)
       MATCH (ref)-[:RESOLVES_TO]->(d)
     } AS rendered,
     EXISTS {
       MATCH (p:JsxPropertyValue)-[:VALUE_FROM|CONSUMES_VALUE|USES_REFERENCE|USES_MEMBER_REFERENCE|READS_FROM|EVAL*1..2]->(ref)
       MATCH (ref)-[:RESOLVES_TO]->(d)
     } AS jsxProp
WHERE rendered OR jsxProp
RETURN d.stableId AS candidateId,
       d.name AS name,
       rendered,
       jsxProp
ORDER BY rendered DESC, jsxProp DESC, name
LIMIT 30;


// ============================================================================
// 2. SYSTEM PROPAGATION
// Component boundary is approximated by the module (repoRelativePath).
// An object propagates if its state entries (writes + reads) occur in more
// than one module.
// ============================================================================

// 2a. Count
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d, w
WITH d, collect(DISTINCT coalesce(w.repoRelativePath, w.repo_relative_path, w.file_path)) AS writeModules
OPTIONAL MATCH (d)<-[:RESOLVES_TO]-(ref)
OPTIONAL MATCH (use)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
WHERE use:ValueRead OR use:ValueWrite
WITH d, writeModules,
     collect(DISTINCT coalesce(use.repoRelativePath, use.repo_relative_path, use.file_path)) AS useModules
WITH d, [m IN writeModules + useModules WHERE m IS NOT NULL] AS raw
UNWIND raw AS m
WITH DISTINCT d, m
WITH d, count(m) AS modules
WHERE modules > 1
RETURN count(*) AS propagatedCandidates,
       max(modules) AS maxModules;

// 2b. Candidate rows
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d, w
WITH d, collect(DISTINCT coalesce(w.repoRelativePath, w.repo_relative_path, w.file_path)) AS writeModules
OPTIONAL MATCH (d)<-[:RESOLVES_TO]-(ref)
OPTIONAL MATCH (use)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
WHERE use:ValueRead OR use:ValueWrite
WITH d, writeModules,
     collect(DISTINCT coalesce(use.repoRelativePath, use.repo_relative_path, use.file_path)) AS useModules
WITH d, [m IN writeModules + useModules WHERE m IS NOT NULL] AS raw
UNWIND raw AS m
WITH DISTINCT d, m
WITH d, count(m) AS modules
WHERE modules > 1
RETURN d.stableId AS candidateId,
       d.name AS name,
       modules
ORDER BY modules DESC
LIMIT 20;


// ============================================================================
// 3. LIFECYCLE
// Create = ValueCreate -[:CREATES_VALUE]-> candidate declaration
// Update = at least one StateWrite/RefWrite (all candidates have this)
// Clear  = ValueClear using a reference that resolves to the declaration
// Finish is not distinguished yet.
// ============================================================================

// 3a. Count
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
OPTIONAL MATCH (c:ValueCreate)-[:CREATES_VALUE]->(d)
WITH d, count(DISTINCT c) AS createEvents
OPTIONAL MATCH (cl:ValueClear)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(r)-[:RESOLVES_TO]->(d)
WITH d, createEvents, count(DISTINCT cl) AS clearEvents
RETURN count(*) AS candidates,
       sum(CASE WHEN createEvents > 0 THEN 1 ELSE 0 END) AS withCreate,
       sum(CASE WHEN clearEvents > 0 THEN 1 ELSE 0 END) AS withClear,
       sum(CASE WHEN createEvents > 0 AND clearEvents > 0 THEN 1 ELSE 0 END) AS withCreateAndClear;

// 3b. Candidate rows
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
OPTIONAL MATCH (c:ValueCreate)-[:CREATES_VALUE]->(d)
WITH d, count(DISTINCT c) AS createEvents
OPTIONAL MATCH (cl:ValueClear)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(r)-[:RESOLVES_TO]->(d)
WITH d, createEvents, count(DISTINCT cl) AS clearEvents
WHERE createEvents > 0 OR clearEvents > 0
RETURN d.stableId AS candidateId,
       d.name AS name,
       createEvents,
       clearEvents
ORDER BY createEvents DESC, clearEvents DESC, name
LIMIT 30;


// ============================================================================
// 4. STATE OWNERSHIP
// The candidate universe already requires at least one StateWrite/RefWrite.
// Writer operations and their enclosing FunctionImplementation are returned as
// the owners. ownerFunctions = 1 is the strict/exclusive-owner reading.
// ============================================================================

// 4a. Count
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
MATCH (w2)-[:WRITES_TO]->(t2)-[:RESOLVES_TO]->(d)
WHERE w2:StateWrite OR w2:RefWrite
OPTIONAL MATCH (w2)-[:ENCLOSED_BY]->(owner:FunctionImplementation)
WITH d,
     count(DISTINCT w2) AS writerOperations,
     count(DISTINCT owner) AS ownerFunctions
RETURN count(*) AS candidates,
       sum(CASE WHEN writerOperations > 0 THEN 1 ELSE 0 END) AS withWriterOperations,
       sum(CASE WHEN ownerFunctions = 1 THEN 1 ELSE 0 END) AS singleOwnerFunction,
       sum(CASE WHEN ownerFunctions > 1 THEN 1 ELSE 0 END) AS multipleOwnerFunctions,
       sum(CASE WHEN ownerFunctions = 0 THEN 1 ELSE 0 END) AS unknownOwnerFunction;

// 4b. Candidate rows
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
MATCH (w2)-[:WRITES_TO]->(t2)-[:RESOLVES_TO]->(d)
WHERE w2:StateWrite OR w2:RefWrite
OPTIONAL MATCH (w2)-[:ENCLOSED_BY]->(owner:FunctionImplementation)
WITH d,
     count(DISTINCT w2) AS writerOperations,
     count(DISTINCT owner) AS ownerFunctions,
     collect(DISTINCT owner.name)[0..3] AS ownerNames
RETURN d.stableId AS candidateId,
       d.name AS name,
       writerOperations,
       ownerFunctions,
       ownerNames
ORDER BY writerOperations DESC
LIMIT 20;


// ============================================================================
// 5. CAUSAL PARTICIPATION
// A state read directly feeds a Branch condition or a Predicate through a
// reference that resolves to the candidate declaration.
// This is static data/condition dependence, not a counterfactual proof.
// ============================================================================

// 5a. Count
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
WITH d,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (b:Branch)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
     } AS branchCondition,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (p:Predicate)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
     } AS predicateCondition
RETURN count(*) AS candidates,
       sum(CASE WHEN branchCondition THEN 1 ELSE 0 END) AS viaBranch,
       sum(CASE WHEN predicateCondition THEN 1 ELSE 0 END) AS viaPredicate,
       sum(CASE WHEN branchCondition OR predicateCondition THEN 1 ELSE 0 END) AS causalCandidates;

// 5b. Candidate rows
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
OPTIONAL MATCH (d)<-[:RESOLVES_TO]-(ref)
OPTIONAL MATCH (b:Branch)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
WITH d, count(DISTINCT b) AS branchConditions
OPTIONAL MATCH (d)<-[:RESOLVES_TO]-(ref2)
OPTIONAL MATCH (p:Predicate)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref2)
WITH d, branchConditions, count(DISTINCT p) AS predicates
WHERE branchConditions > 0 OR predicates > 0
RETURN d.stableId AS candidateId,
       d.name AS name,
       branchConditions,
       predicates
ORDER BY branchConditions DESC, predicates DESC
LIMIT 30;


// ============================================================================
// 6. IDENTITY CONTINUITY
// Two witnesses of identity-preserving transfer to another representation:
//   alias      = ValueAliasDeclaration -[:ALIASES]-> candidate
//   assignFlow = a use of candidate's reference ASSIGNS_VALUE to another
//                declaration/slot
// ============================================================================

// 6a. Count
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
WITH d,
     EXISTS {
       MATCH (a:ValueAliasDeclaration)-[:ALIASES]->(d)
     } AS alias,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (use)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
       MATCH (use)-[:ASSIGNS_VALUE]->(target)
       WHERE target:ValueSlot OR target:LocalBinding OR target:ValueDeclaration OR target:MemberDeclaration
     } AS assignFlow
RETURN count(*) AS candidates,
       sum(CASE WHEN alias THEN 1 ELSE 0 END) AS withAlias,
       sum(CASE WHEN assignFlow THEN 1 ELSE 0 END) AS withAssignFlow,
       sum(CASE WHEN alias OR assignFlow THEN 1 ELSE 0 END) AS identityCandidates;

// 6b. Candidate rows
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
WITH d,
     EXISTS { MATCH (a:ValueAliasDeclaration)-[:ALIASES]->(d) } AS alias,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (use)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
       MATCH (use)-[:ASSIGNS_VALUE]->(target)
       WHERE target:ValueSlot OR target:LocalBinding OR target:ValueDeclaration OR target:MemberDeclaration
     } AS assignFlow
WHERE alias OR assignFlow
RETURN d.stableId AS candidateId,
       d.name AS name,
       alias,
       assignFlow
ORDER BY alias DESC, assignFlow DESC, name
LIMIT 30;


// ============================================================================
// 7. SCORECARD — all six criteria at once
//
// UI         = rendered OR JSX prop (same approximation as Q1)
// Propagation= moduleCount > 1 (same as Q2)
// Lifecycle:
//   strict  = ValueCreate/CREATES_VALUE present (given candidates already
//             have Update by construction)
//   literal = any lifecycle event (Create/Clear or, by construction, Update)
// Owner      = writerOperations > 0 (all candidates by construction)
// Causal     = Branch or Predicate dependence (same as Q5)
// Identity   = alias OR assignFlow (same as Q6)
// ============================================================================
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
WITH d,
     EXISTS {
       MATCH (cc:ComponentConstruction)-[:RENDERS_VALUE]->(v)
       MATCH (v)-[:CONSUMES_VALUE|USES_REFERENCE|USES_MEMBER_REFERENCE|VALUE_FROM|READS_FROM|EVAL*1..2]->(ref)
       MATCH (ref)-[:RESOLVES_TO]->(d)
     } AS uiRendered,
     EXISTS {
       MATCH (p:JsxPropertyValue)-[:VALUE_FROM|CONSUMES_VALUE|USES_REFERENCE|USES_MEMBER_REFERENCE|READS_FROM|EVAL*1..2]->(ref)
       MATCH (ref)-[:RESOLVES_TO]->(d)
     } AS uiProp,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (b:Branch)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
     } AS branchCondition,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (p:Predicate)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
     } AS predicateCausal,
     EXISTS { MATCH (a:ValueAliasDeclaration)-[:ALIASES]->(d) } AS alias,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (use)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
       MATCH (use)-[:ASSIGNS_VALUE]->(target)
       WHERE target:ValueSlot OR target:LocalBinding OR target:ValueDeclaration OR target:MemberDeclaration
     } AS assignFlow,
     EXISTS { MATCH (c:ValueCreate)-[:CREATES_VALUE]->(d) } AS created,
     EXISTS {
       MATCH (cl:ValueClear)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(r)-[:RESOLVES_TO]->(d)
     } AS cleared,
     EXISTS {
       WITH d
       MATCH (w2)-[:WRITES_TO]->(t2)-[:RESOLVES_TO]->(d)
       WHERE w2:StateWrite OR w2:RefWrite
       WITH d, collect(DISTINCT coalesce(w2.repoRelativePath, w2.repo_relative_path, w2.file_path)) AS wm
       OPTIONAL MATCH (d)<-[:RESOLVES_TO]-(ref2)
       OPTIONAL MATCH (use2)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref2)
       WHERE use2:ValueRead OR use2:ValueWrite
       WITH wm, collect(DISTINCT coalesce(use2.repoRelativePath, use2.repo_relative_path, use2.file_path)) AS rm
       WITH [m IN wm + rm WHERE m IS NOT NULL] AS raw
       UNWIND raw AS m
       WITH DISTINCT m
       WITH count(m) AS modules
       WHERE modules > 1
       RETURN modules
     } AS propagated
WITH d,
     (uiRendered OR uiProp) AS ui,
     propagated,
     created AS lifecycleCreate,
     (created OR cleared) AS lifecycleCreateOrClear,
     (branchCondition OR predicateCausal) AS causal,
     (alias OR assignFlow) AS identity
RETURN count(*) AS candidates,
       sum(CASE WHEN ui THEN 1 ELSE 0 END) AS ui,
       sum(CASE WHEN propagated THEN 1 ELSE 0 END) AS propagated,
       sum(CASE WHEN lifecycleCreate THEN 1 ELSE 0 END) AS lifecycleCreatePlus,
       sum(CASE WHEN lifecycleCreateOrClear THEN 1 ELSE 0 END) AS lifecycleCreateOrClear,
       sum(CASE WHEN causal THEN 1 ELSE 0 END) AS causal,
       sum(CASE WHEN identity THEN 1 ELSE 0 END) AS identity,
       sum(CASE WHEN ui AND propagated AND lifecycleCreate AND causal AND identity THEN 1 ELSE 0 END) AS allSixStrict,
       sum(CASE WHEN ui AND propagated AND causal AND identity THEN 1 ELSE 0 END) AS allSixWithLiteralLifecycle;

// 7b. Scorecard — candidates with 4 of the 5 discriminating predicates
// (UI, propagation, strong lifecycle, causal, identity). Ownership is true for
// all candidates by construction and is not shown in the score.
MATCH (w)-[:WRITES_TO]->(t)-[:RESOLVES_TO]->(d)
WHERE (w:StateWrite OR w:RefWrite)
  AND NOT d:System
  AND NOT d:ExternalBoundary
  AND d.name <> 'global'
WITH DISTINCT d
WITH d,
     EXISTS {
       MATCH (cc:ComponentConstruction)-[:RENDERS_VALUE]->(v)
       MATCH (v)-[:CONSUMES_VALUE|USES_REFERENCE|USES_MEMBER_REFERENCE|VALUE_FROM|READS_FROM|EVAL*1..2]->(ref)
       MATCH (ref)-[:RESOLVES_TO]->(d)
     } AS uiRendered,
     EXISTS {
       MATCH (p:JsxPropertyValue)-[:VALUE_FROM|CONSUMES_VALUE|USES_REFERENCE|USES_MEMBER_REFERENCE|READS_FROM|EVAL*1..2]->(ref)
       MATCH (ref)-[:RESOLVES_TO]->(d)
     } AS uiProp,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (b:Branch)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
     } AS branchCondition,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (p:Predicate)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
     } AS predicateCausal,
     EXISTS { MATCH (a:ValueAliasDeclaration)-[:ALIASES]->(d) } AS alias,
     EXISTS {
       MATCH (d)<-[:RESOLVES_TO]-(ref)
       MATCH (use)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref)
       MATCH (use)-[:ASSIGNS_VALUE]->(target)
       WHERE target:ValueSlot OR target:LocalBinding OR target:ValueDeclaration OR target:MemberDeclaration
     } AS assignFlow,
     EXISTS { MATCH (c:ValueCreate)-[:CREATES_VALUE]->(d) } AS created,
     EXISTS { MATCH (cl:ValueClear)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(r)-[:RESOLVES_TO]->(d) } AS cleared,
     EXISTS {
       WITH d
       MATCH (w2)-[:WRITES_TO]->(t2)-[:RESOLVES_TO]->(d)
       WHERE w2:StateWrite OR w2:RefWrite
       WITH d, collect(DISTINCT coalesce(w2.repoRelativePath, w2.repo_relative_path, w2.file_path)) AS wm
       OPTIONAL MATCH (d)<-[:RESOLVES_TO]-(ref2)
       OPTIONAL MATCH (use2)-[:USES_REFERENCE|USES_MEMBER_REFERENCE]->(ref2)
       WHERE use2:ValueRead OR use2:ValueWrite
       WITH wm, collect(DISTINCT coalesce(use2.repoRelativePath, use2.repo_relative_path, use2.file_path)) AS rm
       WITH [m IN wm + rm WHERE m IS NOT NULL] AS raw
       UNWIND raw AS m
       WITH DISTINCT m
       WITH count(m) AS modules
       WHERE modules > 1
       RETURN modules
     } AS propagated
WITH d,
     (uiRendered OR uiProp) AS ui,
     propagated,
     created AS lifecycleCreate,
     (branchCondition OR predicateCausal) AS causal,
     (alias OR assignFlow) AS identity
WITH d, ui, propagated, lifecycleCreate, causal, identity,
     (CASE WHEN ui THEN 1 ELSE 0 END
      + CASE WHEN propagated THEN 1 ELSE 0 END
      + CASE WHEN lifecycleCreate THEN 1 ELSE 0 END
      + CASE WHEN causal THEN 1 ELSE 0 END
      + CASE WHEN identity THEN 1 ELSE 0 END) AS score
WHERE score >= 4
RETURN d.stableId AS candidateId,
       d.name AS name,
       score,
       ui,
       propagated,
       lifecycleCreate,
       causal,
       identity
ORDER BY score DESC, name
LIMIT 30;
