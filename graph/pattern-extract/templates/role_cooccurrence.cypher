// Variable template: several primitive roles in one Fn (or on one receiver key).
// Parameters: $roleDefs [{name, role}], $suffixRoles [{suffix, role}],
//             $requiredRoles [role], $topology same_scope|same_receiver_exact|same_receiver_root.
MATCH (c:Call)
WHERE c.parentFnStableId IS NOT NULL
WITH c, toLower(last(split(coalesce(c.name, c.calleeName, c.callee_name, ''), '.'))) AS n
WITH c, n,
     CASE
       WHEN c.receiverText IS NOT NULL AND c.receiverText <> '' THEN trim(c.receiverText)
       WHEN c.name CONTAINS '.' THEN left(c.name, size(c.name) - size(last(split(c.name, '.'))) - 1)
       ELSE trim(coalesce(c.operation_subject_text, ''))
     END AS receiverText
WITH c, n, receiverText,
     head([r IN $roleDefs WHERE r.name = n | r.role]) AS exactRole
WITH c, n, receiverText,
     CASE
       WHEN exactRole IS NOT NULL THEN exactRole
       ELSE head([s IN $suffixRoles WHERE n ENDS WITH s.suffix | s.role])
     END AS role
WHERE role IS NOT NULL
WITH c, n, receiverText, role,
     CASE $topology
       WHEN 'same_receiver_exact' THEN receiverText
       WHEN 'same_receiver_root' THEN head(split(receiverText, '.'))
       ELSE ''
     END AS topologyKey
WHERE $topology = 'same_scope' OR topologyKey <> ''
WITH c.parentFnStableId AS fnStableId, topologyKey, role,
     collect({
       stableId: c.stableId, role: role,
       name: coalesce(c.calleeName, c.callee_name, c.name, ''),
       syntax: coalesce(c.syntax, ''),
       file: coalesce(c.repoRelativePath, c.repo_relative_path, ''),
       startLine: coalesce(c.startLine, c.start_line, 0),
       kind: 'Call'
     }) AS evidence
WITH fnStableId, topologyKey, collect({role: role, evidence: evidence}) AS groups
WHERE all(r IN $requiredRoles WHERE any(g IN groups WHERE g.role = r))
WITH fnStableId, topologyKey, reduce(acc = [], g IN groups | acc + g.evidence) AS evidence
MATCH (fn:Fn {stableId: fnStableId})
RETURN fn.stableId AS fnStableId,
       coalesce(fn.name, fn.diaName, fn.label, '') AS fnName,
       coalesce(fn.repoRelativePath, fn.repo_relative_path, '') AS fnFile,
       coalesce(fn.startLine, fn.start_line, 0) AS fnStartLine,
       topologyKey,
       evidence
