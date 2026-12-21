// Field-level reconstruction and call-to-call propagation for the concrete
// Telegram immutable-user update slice. IDs are the real graph coordinates.

// S1. getUpdatedUser object: fields rebuilt from its contextual type
MATCH (o:ObjectConstruction {stableId: 'src/global/reducers/users.ts:155:31:158:3'})-[r:CONSTRUCTS_MEMBER]->(m:MemberDeclaration)
RETURN count(DISTINCT m) AS fields,
       sum(CASE WHEN r.explicitProperty THEN 1 ELSE 0 END) AS explicitFields,
       collect(DISTINCT r.resolution) AS resolutions;

// S2. Which fields each spread can contribute
MATCH (o:ObjectConstruction {stableId: 'src/global/reducers/users.ts:155:31:158:3'})-[:SPREADS_FROM]->(s:SpreadValue)
OPTIONAL MATCH (s)-[r:SPREADS_MEMBER]->(m:MemberDeclaration)
RETURN s.stableId AS spread,
       s.startLine AS line,
       count(DISTINCT m) AS fields,
       sum(CASE WHEN r.candidate THEN 1 ELSE 0 END) AS candidates,
       collect(DISTINCT r.resolution) AS resolutions
ORDER BY line;

// S3. updateUser returns the replaceUsers result, and that returned object rebuilds
// all GlobalState fields and explicitly replaces `users`
MATCH (u:FunctionImplementation {stableId: 'src/global/reducers/users.ts:65:7:81:1'})-[:RETURNS_VALUE]->(rc:Call)-[:CALLS]->(rf:FunctionImplementation)-[:RETURNS_VALUE]->(o:ObjectConstruction)-[r:CONSTRUCTS_MEMBER]->(m:MemberDeclaration)
RETURN rf.name AS callee,
       o.stableId AS returnedObject,
       count(DISTINCT m) AS fields,
       collect(DISTINCT CASE WHEN r.explicitProperty THEN m.name END) AS explicitFields;

// S4. The full path from updateUser's returned state object down to the
// constructed ApiUser fields, through the call arguments and return values:
// users -> byId -> [userId] -> updatedUser -> getUpdatedUser -> omitUndefined
// -> the ApiUser object.
MATCH (u:FunctionImplementation {stableId: 'src/global/reducers/users.ts:65:7:81:1'})-[:RETURNS_VALUE]->(rc:Call)-[:CALLS]->(rf:FunctionImplementation)-[:RETURNS_VALUE]->(outer:ObjectConstruction)
MATCH (outer)-[:HAS_PROPERTY]->(usersProp:PropertyValue)-[:VALUE_FROM]->(inner:ObjectConstruction)
MATCH (inner)-[:HAS_PROPERTY]->(byIdProp:PropertyValue)-[:VALUE_FROM]->(newByIdRef)-[:RESOLVES_TO]->(newByIdParam)
MATCH (argObj:ObjectConstruction)-[:BINDS_TO_PARAMETER]->(newByIdParam)
MATCH (argObj)-[:HAS_PROPERTY]->(entryProp:PropertyValue)-[:VALUE_FROM]->(updatedUserRef)-[:RESOLVES_TO]->(callerVar:ValueDeclaration)-[:VALUE_FROM]->(getCall:Call)-[:CALLS]->(getFn:FunctionImplementation)
MATCH (getFn)-[:RETURNS_VALUE]->(retCall:Call)-[:HAS_ARGUMENT]->(argRef)-[:RESOLVES_TO]->(calleeVar:ValueDeclaration)-[:VALUE_FROM]->(userObj:ObjectConstruction)-[:CONSTRUCTS_MEMBER]->(m:MemberDeclaration)
RETURN outer.stableId AS returnedGlobal,
       usersProp.name AS usersSlot,
       inner.stableId AS innerUsers,
       byIdProp.name AS byIdSlot,
       entryProp.name AS entrySlot,
       callerVar.name AS callerVariable,
       getFn.name AS calledFunction,
       retCall.name AS returnedCall,
       userObj.stableId AS constructedUser,
       count(DISTINCT m) AS reachedUserFields,
       collect(DISTINCT m.name)[0..10] AS sampleFields;
