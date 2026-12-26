// Variable template: at least $minMatches write-like calls on one receiver name.
// Parameters: $receiverName, $nameRegex, $minMatches.
MATCH (c:Call)
WHERE c.parentFnStableId IS NOT NULL
WITH c,
     coalesce(c.receiverText, c.operation_subject_text, c.receiver_text, '') AS receiver,
     last(split(coalesce(c.name, c.calleeName, c.callee_name, ''), '.')) AS rawName
WHERE (receiver = $receiverName OR receiver STARTS WITH $receiverName + '.')
  AND rawName =~ $nameRegex
WITH c.parentFnStableId AS fnStableId,
     collect({
       stableId: c.stableId, role: 'writes', name: rawName,
       syntax: coalesce(c.syntax, ''),
       file: coalesce(c.repoRelativePath, c.repo_relative_path, ''),
       startLine: coalesce(c.startLine, c.start_line, 0),
       kind: 'Call'
     }) AS evidence
WHERE size(evidence) >= $minMatches
MATCH (fn:Fn {stableId: fnStableId})
RETURN fn.stableId AS fnStableId,
       coalesce(fn.name, fn.diaName, fn.label, '') AS fnName,
       coalesce(fn.repoRelativePath, fn.repo_relative_path, '') AS fnFile,
       coalesce(fn.startLine, fn.start_line, 0) AS fnStartLine,
       '' AS topologyKey,
       evidence
