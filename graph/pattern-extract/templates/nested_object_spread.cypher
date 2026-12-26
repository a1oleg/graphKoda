// Variable template: a nested object-spread shape matched by $regex.
MATCH (e:ObjectConstruction)
WHERE e.parentFnStableId IS NOT NULL
  AND e.syntax =~ $regex
WITH e.parentFnStableId AS fnStableId,
     collect({
       stableId: e.stableId, role: 'matchedExpression',
       name: coalesce(e.name, e.diaName, e.label, ''),
       syntax: coalesce(e.syntax, ''),
       file: coalesce(e.repoRelativePath, e.repo_relative_path, ''),
       startLine: coalesce(e.startLine, e.start_line, 0),
       kind: 'ObjectConstruction'
     }) AS evidence
MATCH (fn:Fn {stableId: fnStableId})
RETURN fn.stableId AS fnStableId,
       coalesce(fn.name, fn.diaName, fn.label, '') AS fnName,
       coalesce(fn.repoRelativePath, fn.repo_relative_path, '') AS fnFile,
       coalesce(fn.startLine, fn.start_line, 0) AS fnStartLine,
       '' AS topologyKey,
       evidence
