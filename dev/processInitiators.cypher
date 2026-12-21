// ============================================================================
// Process initiators — first-pass Cypher probes for the local Neo4j graph.
// The graph is read-only here. Three sections:
//   A. User-input initiators (UI events, gestures, device/CLI interfaces)
//   B. External inbound initiators (RPC/HTTP, subscriptions, SDK callbacks,
//      worker/WebSocket/ServiceWorker message and connection boundaries)
//   C. Internal initiators (timers, schedulers, internal buses/callbacks,
//      state-change reactions, background workers)
//
// "Initiator" below = a call site in the graph that can START an operation.
// The queries classify call sites by callee name/event name, they are static
// candidates, not a runtime proof that an event actually fired.
// ============================================================================


// ============================================================================
// A. USER INPUT / UI EVENTS
// ============================================================================

// A1. JSX event properties — how many event attributes of each type exist
MATCH (p:JsxPropertyValue)
WHERE p.name STARTS WITH 'on'
RETURN p.name AS event, count(*) AS props
ORDER BY props DESC
LIMIT 40;

// A1b. JSX event properties — totals
MATCH (p:JsxPropertyValue)
WHERE p.name STARTS WITH 'on'
RETURN count(*) AS eventProps, count(DISTINCT p.name) AS distinctEventNames;

// A2. DOM event listeners registered through addEventListener
MATCH (c:Call)
WHERE toLower(c.name) CONTAINS 'addeventlistener'
RETURN count(*) AS listenerRegistrations;

// A3. DOM listeners by event type (literal event name from the first quoted arg)
MATCH (c:Call)
WHERE toLower(c.name) CONTAINS 'addeventlistener'
WITH c, split(c.syntax, "'")[1] AS eventType
RETURN eventType, count(*) AS listeners
ORDER BY listeners DESC
LIMIT 30;

// A4. Device / clipboard / file-picker interfaces
MATCH (c:Call)
WHERE toLower(c.name) CONTAINS 'getusermedia'
   OR toLower(c.name) CONTAINS 'getdisplaymedia'
   OR toLower(c.name) CONTAINS 'enumeratedevices'
   OR toLower(c.name) CONTAINS 'clipboard'
   OR toLower(c.name) CONTAINS 'showopenfilepicker'
   OR toLower(c.name) CONTAINS 'showsavefilepicker'
RETURN c.name AS callName, count(*) AS calls
ORDER BY calls DESC
LIMIT 25;

// A5. CLI candidates (process.argv / stdin / readline): what is actually there
MATCH (c:Call)
WHERE toLower(c.syntax) CONTAINS 'process.argv'
   OR toLower(c.syntax) CONTAINS 'process.stdin'
   OR toLower(c.name) CONTAINS 'readline'
   OR toLower(c.name) CONTAINS 'yargs'
   OR toLower(c.name) CONTAINS 'commander'
RETURN c.name AS callName,
       substring(c.syntax, 0, 160) AS syntax,
       coalesce(c.repoRelativePath, c.file_path, c.repo_relative_path) AS path,
       c.stableId AS id
LIMIT 20;


// ============================================================================
// B. EXTERNAL INBOUND
// ============================================================================

// B1. HTTP / RPC / message calls (outgoing requests and their results are the
// main way external data arrives in this browser client)
MATCH (c:Call)
WHERE toLower(c.name) IN ['invokerequest', 'fetch', 'client.invoke', 'postmessage',
                          'mediaLoader.fetch', 'navigator.serviceworker.controller.postmessage']
RETURN c.name AS callName, count(*) AS calls
ORDER BY calls DESC;

// B1b. fetch-family calls, grouped by exact name
MATCH (c:Call)
WHERE toLower(c.name) CONTAINS 'fetch'
RETURN c.name AS callName, count(*) AS calls
ORDER BY calls DESC
LIMIT 20;

// B2. Update / subscription entry points
MATCH (c:Call)
WHERE toLower(c.name) IN ['processupdate', 'initupdatesmanager', 'onupdate',
                          'subscribe', 'unsubscribe', 'initializewebsync']
RETURN c.name AS callName, count(*) AS calls
ORDER BY calls DESC;

// B2b. ServiceWorker boundary events (push, message, fetch, sync, ...)
MATCH (c:Call)
WHERE c.name = 'self.addEventListener'
WITH c, split(c.syntax, "'")[1] AS eventType
RETURN eventType, count(*) AS listeners
ORDER BY listeners DESC;

// B3. External SDK callbacks — GramJS 'on*' functions in api/gramjs
MATCH (f:FunctionImplementation)
WHERE f.repoRelativePath STARTS WITH 'src/api/gramjs/'
  AND f.name =~ 'on[A-Z].*'
RETURN f.name AS callback,
       f.repoRelativePath AS path,
       f.stableId AS id
ORDER BY callback;

// B4. Worker / SharedWorker / WebSocket construction sites
MATCH (c:Call)
WHERE toLower(c.syntax) CONTAINS 'new worker('
   OR toLower(c.syntax) CONTAINS 'new sharedworker('
   OR toLower(c.syntax) CONTAINS 'new websocket('
RETURN c.name AS callName,
       substring(c.syntax, 0, 160) AS syntax,
       coalesce(c.repoRelativePath, c.file_path, c.repo_relative_path) AS path,
       c.stableId AS id
LIMIT 20;


// ============================================================================
// C. INTERNAL INITIATORS
// ============================================================================

// C1. Timer / frame / microtask scheduling calls
MATCH (c:Call)
WHERE toLower(c.name) IN ['settimeout', 'setinterval', 'requestanimationframe',
                          'queuemicrotask', 'requestidlecallback']
RETURN c.name AS timer, count(*) AS calls
ORDER BY calls DESC;

// C1b. setTimeout/setInterval owners — who schedules timers
MATCH (c:Call)
WHERE toLower(c.name) IN ['settimeout', 'setinterval']
WITH c, c.parentFnStableId AS pid
OPTIONAL MATCH (f:FunctionImplementation {stableId: pid})
RETURN c.name AS timer, coalesce(f.name, '<unknown>') AS owner, count(*) AS calls
ORDER BY calls DESC
LIMIT 25;

// C2. Scheduler calls (telegram-tt fastRaf / requestMutation / requestMeasure etc.)
MATCH (c:Call)
WHERE c.name IN ['requestMutation', 'requestMeasure', 'requestForcedReflow', 'fastRaf', 'onTickEnd']
RETURN c.name AS scheduler, count(*) AS calls
ORDER BY calls DESC;

// C3. Internal event bus / callback registration
MATCH (c:Call)
WHERE c.name IN ['addActionHandler', 'addCallback', 'removeCallback', 'subscribe',
                 'unsubscribe', 'onUpdate', 'processUpdate']
RETURN c.name AS busCall, count(*) AS calls
ORDER BY calls DESC;

// C4. Reactions to state/derived changes — effect hooks
MATCH (c:Call)
WHERE c.name IN ['useEffect', 'useLayoutEffect', 'useEffectWithPrevDeps',
                 'useEffectOnce', 'useLayoutEffectWithPrevDeps', 'useEffectBase']
RETURN c.name AS effectHook, count(*) AS calls
ORDER BY calls DESC;

// C4b. addCallback registrations — global-state change reactions
MATCH (c:Call)
WHERE toLower(c.name) = 'addcallback'
RETURN substring(c.syntax, 0, 180) AS syntax,
       c.stableId AS id
LIMIT 10;

// C5. Background task launches (worker-family calls)
MATCH (c:Call)
WHERE toLower(c.name) CONTAINS 'worker'
RETURN c.name AS callName, count(*) AS calls
ORDER BY calls DESC
LIMIT 25;


// ============================================================================
// D. INITIATOR → HANDLER — first step from event to process
// ============================================================================

// D1. How many JSX event props reach an actual FunctionImplementation body
MATCH (p:JsxPropertyValue)
WHERE p.name STARTS WITH 'on'
MATCH (p)-[:VALUE_FROM]->(v)
OPTIONAL MATCH (v)-[:RESOLVES_TO]->(t)
WITH p, v, t
OPTIONAL MATCH (t)-[:VALUE_FROM]->(directFn:FunctionImplementation)
WITH p, v, t, directFn
OPTIONAL MATCH (t)-[:VALUE_FROM]->(c:Call)-[:HAS_ARGUMENT]->(wrappedFn:FunctionImplementation)
RETURN count(DISTINCT p) AS totalProps,
       count(DISTINCT CASE WHEN v:FunctionImplementation THEN p END) AS inlineFunctions,
       count(DISTINCT CASE WHEN t:FunctionImplementation THEN p END) AS targetFunctions,
       count(DISTINCT CASE WHEN directFn IS NOT NULL THEN p END) AS viaDirectValueFrom,
       count(DISTINCT CASE WHEN wrappedFn IS NOT NULL THEN p END) AS viaWrapperCall,
       count(DISTINCT CASE WHEN v:FunctionImplementation
                             OR t:FunctionImplementation
                             OR directFn IS NOT NULL
                             OR wrappedFn IS NOT NULL THEN p END) AS resolvedToFunctionBody;

// D2. Handler targets by number of JSX event props
MATCH (p:JsxPropertyValue)
WHERE p.name STARTS WITH 'on'
MATCH (p)-[:VALUE_FROM]->(v)
OPTIONAL MATCH (v)-[:RESOLVES_TO]->(t)
WITH coalesce(t.stableId, v.stableId) AS handlerId,
     coalesce(t.name, v.name) AS handlerName,
     coalesce(t.repoRelativePath, t.file_path, t.repo_relative_path) AS handlerPath,
     collect(DISTINCT p.name) AS events,
     count(*) AS sites
WHERE handlerName IS NOT NULL
RETURN handlerName AS handler,
       handlerPath AS path,
       events[0..4] AS events,
       size(events) AS eventTypes,
       sites
ORDER BY sites DESC
LIMIT 30;

// D3. Kinds of target a JSX event property points to
MATCH (p:JsxPropertyValue)
WHERE p.name STARTS WITH 'on'
MATCH (p)-[:VALUE_FROM]->(v)
OPTIONAL MATCH (v)-[:RESOLVES_TO]->(t)
WITH p, v, t,
     CASE
       WHEN t:FunctionImplementation THEN 'targetFunction'
       WHEN t IS NOT NULL AND t:Parameter THEN 'callbackParameter'
       WHEN t IS NOT NULL AND t:LocalBinding THEN 'localValue'
       WHEN t IS NOT NULL THEN 'otherDeclaration'
       WHEN v:FunctionImplementation THEN 'inlineFunction'
       ELSE 'unresolvedExpr'
     END AS kind
RETURN kind, count(*) AS props
ORDER BY props DESC;

// D4. Wrapper calls that hide the actual handler callback
MATCH (p:JsxPropertyValue)
WHERE p.name STARTS WITH 'on'
MATCH (p)-[:VALUE_FROM]->(v)
OPTIONAL MATCH (v)-[:RESOLVES_TO]->(t)
WITH p, v, t
OPTIONAL MATCH (t)-[:VALUE_FROM]->(c:Call)-[:HAS_ARGUMENT]->(fn:FunctionImplementation)
WITH c.name AS wrapper, count(DISTINCT p) AS props, count(DISTINCT fn) AS functions
WHERE wrapper IS NOT NULL
RETURN wrapper, props, functions
ORDER BY props DESC
LIMIT 20;

// D5. Registered action names on the internal addActionHandler bus
MATCH (c:Call {name: 'addActionHandler'})-[r:HAS_ARGUMENT]->(a)
WHERE a.name STARTS WITH "'"
RETURN count(DISTINCT a.name) AS distinctActionLiterals, count(*) AS firstArgs;

// D6. The resolved handler FunctionImplementation IDs.
// Use the returned list as $handlerIds for section E.
MATCH (p:JsxPropertyValue)
WHERE p.name STARTS WITH 'on'
MATCH (p)-[:VALUE_FROM]->(v)
OPTIONAL MATCH (v)-[:RESOLVES_TO]->(t)
OPTIONAL MATCH (t)-[:VALUE_FROM]->(df:FunctionImplementation)
OPTIONAL MATCH (t)-[:VALUE_FROM]->(c:Call)-[:HAS_ARGUMENT]->(wf:FunctionImplementation)
WITH coalesce(
       CASE WHEN v:FunctionImplementation THEN v END,
       CASE WHEN t:FunctionImplementation THEN t END,
       df,
       wf
     ) AS fn
WHERE fn IS NOT NULL
RETURN collect(DISTINCT fn.stableId) AS handlerIds;


// ============================================================================
// E. HANDLER → CALLS — needs $handlerIds (the list returned by D6)
// ============================================================================

// E1. Call footprint of resolved JSX handlers
MATCH (call:Call)
WHERE call.parentFnStableId IN $handlerIds
WITH call.parentFnStableId AS fnId, count(call) AS calls
RETURN count(*) AS fnsWithCalls, sum(calls) AS callSites, max(calls) AS maxCalls;

// E2. Direct callees that resolve to FunctionImplementation via CALLS|CALL
MATCH (call:Call)
WHERE call.parentFnStableId IN $handlerIds
WITH call
MATCH (call)-[:CALLS|CALL]->(callee:FunctionImplementation)
RETURN count(*) AS resolvedEdges,
       count(DISTINCT call) AS resolvedCallSites,
       count(DISTINCT callee) AS distinctCallees,
       count(DISTINCT call.parentFnStableId) AS handlersWithResolvedCallees;

// E3. Shared callee hubs — functions called by the most distinct handlers
MATCH (call:Call)
WHERE call.parentFnStableId IN $handlerIds
WITH call
MATCH (call)-[:CALLS|CALL]->(callee:FunctionImplementation)
RETURN callee.name AS callee,
       callee.repoRelativePath AS path,
       count(DISTINCT call.parentFnStableId) AS handlers,
       count(DISTINCT call) AS callSites
ORDER BY handlers DESC, callSites DESC
LIMIT 25;

// E4. Handlers whose calls did not resolve to a FunctionImplementation
MATCH (call:Call)
WHERE call.parentFnStableId IN $handlerIds
  AND NOT EXISTS { MATCH (call)-[:CALLS|CALL]->(:FunctionImplementation) }
RETURN count(DISTINCT call.parentFnStableId) AS handlersWithoutResolvedCalls,
       count(*) AS unresolvedCallSites;

// E5. Most frequent unresolved callee texts
MATCH (call:Call)
WHERE call.parentFnStableId IN $handlerIds
  AND NOT EXISTS { MATCH (call)-[:CALLS|CALL]->(:FunctionImplementation) }
RETURN call.name AS calleeText, count(*) AS calls
ORDER BY calls DESC
LIMIT 25;


// ============================================================================
// F. SHARED HUBS — first grouping of handler functions into process candidates
// Requires $handlerIds from D6.
// ============================================================================

// F1. Concrete shared callee functions, with their registered action name if any
MATCH (call:Call)
WHERE call.parentFnStableId IN $handlerIds
WITH call
MATCH (call)-[:CALLS|CALL]->(hub:FunctionImplementation)
WITH hub, count(DISTINCT call.parentFnStableId) AS handlers, count(DISTINCT call) AS callSites
ORDER BY handlers DESC
LIMIT 25
OPTIONAL MATCH (reg:Call {name: 'addActionHandler'})-[:HAS_ARGUMENT]->(lit)
WHERE lit.name STARTS WITH "'"
  AND EXISTS { MATCH (reg)-[:HAS_ARGUMENT]->(hub) }
WITH hub, handlers, callSites, collect(DISTINCT lit.name)[0..3] AS registeredActions
RETURN hub.name AS hubName,
       hub.repoRelativePath AS hubPath,
       hub.stableId AS hubStableId,
       handlers,
       callSites,
       registeredActions
ORDER BY handlers DESC, hubPath;

// F2. How many resolved hubs does each handler call?
MATCH (call:Call)
WHERE call.parentFnStableId IN $handlerIds
WITH call
MATCH (call)-[:CALLS|CALL]->(hub:FunctionImplementation)
WITH call.parentFnStableId AS handlerId, count(DISTINCT hub) AS hubs
RETURN count(*) AS handlers,
       max(hubs) AS maxHubs,
       sum(CASE WHEN hubs = 1 THEN 1 ELSE 0 END) AS singleHub,
       sum(CASE WHEN hubs > 1 THEN 1 ELSE 0 END) AS multiHub;

// F3. Shared hubs — registered action handlers vs other shared functions
MATCH (call:Call)
WHERE call.parentFnStableId IN $handlerIds
WITH call
MATCH (call)-[:CALLS|CALL]->(hub:FunctionImplementation)
WITH hub, count(DISTINCT call.parentFnStableId) AS handlers
WHERE handlers > 1
OPTIONAL MATCH (reg:Call {name: 'addActionHandler'})-[:HAS_ARGUMENT]->(lit)
WHERE lit.name STARTS WITH "'"
  AND EXISTS { MATCH (reg)-[:HAS_ARGUMENT]->(hub) }
RETURN count(DISTINCT hub) AS hubsWithManyHandlers,
       count(DISTINCT CASE WHEN lit IS NOT NULL THEN hub.stableId END) AS registeredActionHubs,
       count(DISTINCT lit.name) AS distinctActionNames;

// F4. All action-handler hubs reached by JSX handlers
MATCH (call:Call)
WHERE call.parentFnStableId IN $handlerIds
WITH call
MATCH (call)-[:CALLS|CALL]->(hub:FunctionImplementation)
WITH DISTINCT hub
MATCH (reg:Call {name: 'addActionHandler'})-[:HAS_ARGUMENT]->(lit), (reg)-[:HAS_ARGUMENT]->(hub)
WHERE lit.name STARTS WITH "'"
RETURN count(DISTINCT hub) AS actionHandlerHubs,
       count(DISTINCT lit.name) AS actionNames;


// ============================================================================
// G. HUB DEEP DIVE — trace one chosen hub from initiators to direct callees
// Requires $hubId, for example the openChat hub:
//   'src/global/actions/api/chats.ts:228:29:281:1'
// ============================================================================

// G1. Upstream JSX events that reach the hub through resolved handlers
MATCH (call:Call)-[:CALLS|CALL]->(hub:FunctionImplementation {stableId: $hubId})
WITH DISTINCT call.parentFnStableId AS hid
MATCH (h:FunctionImplementation {stableId: hid})
MATCH (p:JsxPropertyValue)
WHERE p.name STARTS WITH 'on'
MATCH (p)-[:VALUE_FROM]->(v)
OPTIONAL MATCH (v)-[:RESOLVES_TO]->(t)
OPTIONAL MATCH (t)-[:VALUE_FROM]->(df:FunctionImplementation)
OPTIONAL MATCH (t)-[:VALUE_FROM]->(wrapperCall:Call)-[:HAS_ARGUMENT]->(wf:FunctionImplementation)
WITH p, h, coalesce(
       CASE WHEN v:FunctionImplementation THEN v END,
       CASE WHEN t:FunctionImplementation THEN t END,
       df,
       wf
     ) AS fn
WHERE fn = h
RETURN p.name AS event,
       count(DISTINCT p) AS props,
       count(DISTINCT h) AS handlers
ORDER BY props DESC;

// G2. All handler functions calling the hub (not only JSX-linked)
MATCH (call:Call)-[:CALLS|CALL]->(:FunctionImplementation {stableId: $hubId})
WITH DISTINCT call.parentFnStableId AS handlerId
RETURN count(*) AS callerHandlerFunctions;

// G3. JSX-linked handler functions for the hub
MATCH (call:Call)-[:CALLS|CALL]->(hub:FunctionImplementation {stableId: $hubId})
WITH DISTINCT call.parentFnStableId AS hid
MATCH (h:FunctionImplementation {stableId: hid})
MATCH (p:JsxPropertyValue)
WHERE p.name STARTS WITH 'on'
MATCH (p)-[:VALUE_FROM]->(v)
OPTIONAL MATCH (v)-[:RESOLVES_TO]->(t)
OPTIONAL MATCH (t)-[:VALUE_FROM]->(df:FunctionImplementation)
OPTIONAL MATCH (t)-[:VALUE_FROM]->(wrapperCall:Call)-[:HAS_ARGUMENT]->(wf:FunctionImplementation)
WITH DISTINCT h, p, coalesce(
       CASE WHEN v:FunctionImplementation THEN v END,
       CASE WHEN t:FunctionImplementation THEN t END,
       df,
       wf
     ) AS fn
WHERE fn = h
RETURN h.repoRelativePath AS path, h.startLine AS line, h.name AS name, p.name AS event
ORDER BY path, line;

// G4. Direct callees of the hub that resolve to FunctionImplementation.
// A scoped import may keep a call's flow node under a horizontal-owner suffix
// while the canonical Call has the stableId prefix, so join both forms.
MATCH (site)
WHERE site.parentFnStableId = $hubId AND site.stableId IS NOT NULL
WITH DISTINCT split(site.stableId, ':horizontal-owner-')[0] AS sid
WHERE NOT sid STARTS WITH 'flow:' AND NOT sid STARTS WITH 'visual:'
MATCH (call:Call {stableId: sid})
WHERE NOT call:VisualProxy
MATCH (call)-[:CALLS|CALL]->(callee:FunctionImplementation)
RETURN callee.name AS callee,
       callee.repoRelativePath AS path,
       callee.stableId AS calleeId,
       count(DISTINCT call) AS calls
ORDER BY calls DESC, callee, path;

// G5. Direct semantic calls of the hub that did not resolve to a function
MATCH (site)
WHERE site.parentFnStableId = $hubId AND site.stableId IS NOT NULL
WITH DISTINCT split(site.stableId, ':horizontal-owner-')[0] AS sid
WHERE NOT sid STARTS WITH 'flow:' AND NOT sid STARTS WITH 'visual:'
MATCH (call:Call {stableId: sid})
WHERE NOT call:VisualProxy
  AND NOT EXISTS { MATCH (call)-[:CALLS|CALL]->(:FunctionImplementation) }
RETURN call.name AS callName, count(*) AS calls
ORDER BY calls DESC;

// G6. Dynamic-member calls resolved by a literal keyed handler registration.
// These are candidates (candidate=true), not proof of a unique runtime target.
MATCH (site)
WHERE site.parentFnStableId = $hubId AND site.stableId IS NOT NULL
WITH DISTINCT split(site.stableId, ':horizontal-owner-')[0] AS sid
WHERE NOT sid STARTS WITH 'flow:' AND NOT sid STARTS WITH 'visual:'
MATCH (call:Call {stableId: sid})-[r:CALLS]->(handler:FunctionImplementation)
WHERE NOT call:VisualProxy
  AND r.resolution = 'literal-key-registered-handler-candidate'
RETURN DISTINCT call.name AS callName,
       call.startLine AS callLine,
       r.key AS registryKey,
       r.candidate AS candidate,
       handler.repoRelativePath AS handlerPath,
       handler.startLine AS handlerLine
ORDER BY callLine, handlerPath;


// ============================================================================
// H. NEXT LEVEL — direct call neighbourhood for a list of function IDs
// Requires $functionIds (for example the G4 callees of openChat and the
// action-handler functions resolved for actions.requestChatUpdate and
// actions.processOpenChatOrThread).
// ============================================================================

// H1. Per-function call footprint and resolved direct callees
UNWIND $functionIds AS fid
MATCH (h:FunctionImplementation {stableId: fid})
OPTIONAL MATCH (call:Call {parentFnStableId: fid})
WITH h, count(call) AS calls
OPTIONAL MATCH (c2:Call {parentFnStableId: h.stableId})-[:CALLS|CALL]->(f:FunctionImplementation)
RETURN h.name AS functionName,
       h.repoRelativePath AS path,
       calls,
       count(DISTINCT c2) AS resolvedCalls,
       collect(DISTINCT f.name)[0..25] AS resolvedCallees
ORDER BY calls DESC;

// H2. Resolved direct callees per function
UNWIND $functionIds AS fid
MATCH (h:FunctionImplementation {stableId: fid})
MATCH (call:Call {parentFnStableId: fid})-[:CALLS|CALL]->(f:FunctionImplementation)
RETURN h.name AS fromFunction,
       h.repoRelativePath AS fromPath,
       f.name AS callee,
       f.repoRelativePath AS calleePath,
       f.stableId AS calleeId,
       count(DISTINCT call) AS calls
ORDER BY fromPath, calls DESC, callee;

// H3. Unresolved direct callees per function
UNWIND $functionIds AS fid
MATCH (h:FunctionImplementation {stableId: fid})
MATCH (call:Call {parentFnStableId: fid})
WHERE NOT EXISTS { MATCH (call)-[:CALLS|CALL]->(:FunctionImplementation) }
RETURN h.name AS fromFunction,
       h.repoRelativePath AS fromPath,
       call.name AS callName,
       count(*) AS calls
ORDER BY fromPath, calls DESC;
