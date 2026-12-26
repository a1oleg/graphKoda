"""Extractor 1.5: Cypher-only composite pattern/algorithm recognition in Neo4j.

The source graph is already materialized in Neo4j. This script never reads
DuckDB and never emits atomic library calls as pattern instances. Each rule is
a Cypher query over existing graph primitives; only a combined subgraph
(several primitive calls in one Fn, or a nested object-construction shape)
becomes a PatternInstance.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import time
import uuid
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from neo4j import GraphDatabase


HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
DEFAULT_DATA_ROOT = Path(r"C:\GitHub\graphKoda-data")
DEFAULT_LIBRARY = HERE / "pattern-library.v3.json"
DEFAULT_ENV_FILE = REPO_ROOT / "graph" / ".env"
EXTRACTOR_VERSION = "1.5.0"
TARGET_ORDER = ("web-ts", "macos-swift")
NEO4J_DATABASES = {"web-ts": "neo4j", "macos-swift": "telegram-macos"}
ALLOWED_CATEGORIES = {"algorithm", "design-pattern"}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_env_file(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" not in line or line.lstrip().startswith("#"):
            continue
        key, value = line.split("=", 1)
        env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def open_driver(env_file: Path = DEFAULT_ENV_FILE):
    env = load_env_file(env_file)
    return GraphDatabase.driver(
        env["NEO4J_URI"],
        auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )


def load_library(path: Path) -> dict[str, Any]:
    library = json.loads(path.read_text(encoding="utf-8"))
    if library.get("schema") != "graphKoda.patternLibrary.v3":
        raise ValueError("pattern library must use the parameterized v3 schema")
    if not library.get("duckdbUsed") is False or library.get("persistence") != "neo4j-cypher-only":
        raise ValueError("pattern library must declare Neo4j/Cypher-only composite discovery")
    rules = library.get("rules") or []
    if not rules:
        raise ValueError("pattern library has no rules")
    templates = library.get("templates") or {}
    for name, file_name in templates.items():
        template_path = (path.parent / file_name).resolve()
        if not template_path.is_file():
            raise FileNotFoundError(template_path)
        templates[name] = {"file": file_name, "cypher": template_path.read_text(encoding="utf-8")}
    roles = library.get("primitiveRoles") or {}
    for role, spec in roles.items():
        if not spec.get("names"):
            raise ValueError(f"primitive role {role} has no names")
        for name in spec.get("names", []):
            if not isinstance(name, str) or not name:
                raise ValueError(f"primitive role {role}: name must be a non-empty string")
        for suffix in spec.get("suffixes", []):
            if not isinstance(suffix, str) or not suffix:
                raise ValueError(f"primitive role {role}: suffix must be a non-empty string")
    ids: set[str] = set()
    for rule in rules:
        rule_id = rule.get("id")
        if not rule_id or rule_id in ids:
            raise ValueError(f"duplicate or missing rule id: {rule_id}")
        ids.add(rule_id)
        if rule.get("category") not in ALLOWED_CATEGORIES:
            raise ValueError(f"{rule_id}: invalid category")
        if rule.get("detector") != "neo4j_cypher_subgraph":
            raise ValueError(f"{rule_id}: only composite Neo4j Cypher templates are allowed")
        template_name = rule.get("template")
        if template_name not in templates:
            raise ValueError(f"{rule_id}: unknown template {template_name}")
        rule["parameters"] = build_template_params(library, rule)
        rule["queryFile"] = templates[template_name]["file"]
    return library


def build_template_params(library: dict[str, Any], rule: dict[str, Any]) -> dict[str, Any]:
    """Expand a rule declaration into concrete Cypher parameters for its template."""
    template = rule.get("template")
    roles = library.get("primitiveRoles") or {}
    if template == "role_cooccurrence":
        required = list(rule.get("roles") or [])
        if len(set(required)) < 2:
            raise ValueError(f"{rule.get('id')}: a composite role template needs at least two distinct roles")
        unknown = [role for role in required if role not in roles]
        if unknown:
            raise ValueError(f"{rule.get('id')}: unknown primitive roles {unknown}")
        topology = rule.get("topology") or "same_scope"
        if topology not in (library.get("topologies") or {}):
            raise ValueError(f"{rule.get('id')}: unknown topology {topology}")
        role_defs = []
        suffix_roles = []
        for role in required:
            spec = roles[role]
            for name in spec.get("names", []):
                role_defs.append({"name": name.lower(), "role": role})
            for suffix in spec.get("suffixes", []):
                suffix_roles.append({"suffix": suffix.lower(), "role": role})
        return {"roleDefs": role_defs, "suffixRoles": suffix_roles, "requiredRoles": required, "topology": topology}
    parameters = dict(rule.get("params") or {})
    if template == "receiver_write_cooccurrence":
        if not isinstance(parameters.get("receiverName"), str) or not parameters["receiverName"]:
            raise ValueError(f"{rule.get('id')}: receiverName is required")
        if not isinstance(parameters.get("nameRegex"), str):
            raise ValueError(f"{rule.get('id')}: nameRegex is required")
        re.compile(parameters["nameRegex"])
        if int(parameters.get("minMatches") or 0) < 2:
            raise ValueError(f"{rule.get('id')}: minMatches must be at least 2")
        parameters["minMatches"] = int(parameters["minMatches"])
        return parameters
    if template == "nested_object_spread":
        regex = parameters.get("regex")
        if not isinstance(regex, str) or not regex:
            raise ValueError(f"{rule.get('id')}: regex is required")
        re.compile(regex)
        return parameters
    raise ValueError(f"{rule.get('id')}: unsupported template {template}")


def _batches(items: list[dict[str, Any]], size: int) -> Iterable[list[dict[str, Any]]]:
    for index in range(0, len(items), size):
        yield items[index:index + size]


def _rule_node_id(target: str, library: dict[str, Any], rule_id: str) -> str:
    return f"pattern-rule:{target}:{library['id']}@{library['version']}:{rule_id}"


def _json_text(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _normalize_evidence(items: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    unique: dict[tuple[str, str], dict[str, Any]] = {}
    for item in items or []:
        if not item or not item.get("stableId") or not item.get("role"):
            continue
        stable_id = str(item["stableId"])
        role = str(item["role"])
        unique[(stable_id, role)] = {
            "stableId": stable_id,
            "role": role,
            "kind": str(item.get("kind") or "Call"),
            "name": str(item.get("name") or ""),
            "syntax": str(item.get("syntax") or ""),
            "file": str(item.get("file") or ""),
            "startLine": int(item.get("startLine") or 0),
        }
    return sorted(unique.values(), key=lambda item: (item["role"], item["stableId"]))


def discover_target(driver, database: str, target: str, library: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Run the library's Cypher queries and package composite subgraphs in memory."""
    started = time.monotonic()
    instances: list[dict[str, Any]] = []
    rules_evaluated = 0
    with driver.session(database=database, notifications_min_severity="OFF") as session:
        for rule in library["rules"]:
            if target not in rule["appliesTo"]:
                continue
            rules_evaluated += 1
            template = library["templates"][rule["template"]]
            for record in session.run(template["cypher"], **(rule.get("parameters") or {})):
                fn_stable_id = record.get("fnStableId")
                if not fn_stable_id:
                    continue
                evidence = _normalize_evidence(record.get("evidence") or [])
                if not evidence:
                    continue
                evidence_ids = sorted({item["stableId"] for item in evidence})
                role_ids: dict[str, set[str]] = defaultdict(set)
                for item in evidence:
                    role_ids[item["role"]].add(item["stableId"])
                role_fields: dict[str, Any] = {"function": fn_stable_id}
                for role, ids in sorted(role_ids.items()):
                    key = "matchedExpressionIds" if role == "matchedExpression" else f"{role}CallIds"
                    role_fields[key] = sorted(ids)
                roles = dict(sorted(role_fields.items()))
                digest_source = json.dumps({
                    "target": target, "ruleId": rule["id"], "fnStableId": fn_stable_id,
                    "topologyKey": record.get("topologyKey") or "",
                    "roles": {key: value for key, value in roles.items() if key != "function"},
                }, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                digest = hashlib.sha256(digest_source.encode("utf-8")).hexdigest()[:20]
                instances.append({
                    "id": f"pattern:{target}:{rule['id']}:{digest}",
                    "target": target,
                    "patternId": rule["id"],
                    "category": rule["category"],
                    "title": rule["title"],
                    "scope": {
                        "fnStableId": fn_stable_id,
                        "fnName": record.get("fnName") or None,
                        "file": record.get("fnFile") or None,
                        "startLine": int(record.get("fnStartLine") or 0),
                    },
                    "roles": roles,
                    "ruleId": rule["id"],
                    "evidenceIds": evidence_ids,
                    "evidence": evidence,
                    "derivation": {
                        "detector": "neo4j_cypher_subgraph",
                        "template": rule["template"],
                        "topology": rule.get("topology") or record.get("topologyKey") or None,
                        "topologyKey": record.get("topologyKey") or None,
                        "queryFile": rule["queryFile"],
                        "components": list(rule.get("components") or []),
                        "evidenceCount": len(evidence),
                    },
                })
    instances.sort(key=lambda item: (item["patternId"], item["scope"]["fnStableId"], item["id"]))
    by_pattern = Counter(item["patternId"] for item in instances)
    by_category = Counter(item["category"] for item in instances)
    functions_matched = len({item["scope"]["fnStableId"] for item in instances})
    summary = {
        "schema": "graphKoda.patternExtraction.graphRun.v2",
        "target": target,
        "extractorVersion": EXTRACTOR_VERSION,
        "library": {"id": library["id"], "version": library["version"]},
        "persistence": "neo4j-cypher-only",
        "duckdbUsed": False,
        "durationMs": int(round((time.monotonic() - started) * 1000)),
        "counts": {
            "patternInstances": len(instances),
            "functionsMatched": functions_matched,
            "rulesEvaluated": rules_evaluated,
            "byPattern": dict(sorted(by_pattern.items())),
            "byCategory": dict(sorted(by_category.items())),
        },
        "sourceGraph": {"catalog": "neo4j-graph", "database": database, "provenance": {"id": f"neo4j:{database}"}},
    }
    return summary, instances


def _evidence_roles(instance: dict[str, Any]) -> dict[str, list[str]]:
    """Convert instance.roles into role -> evidenceIds for EVIDENCE edges."""
    roles = instance.get("roles") or {}
    by_evidence: dict[str, set[str]] = defaultdict(set)
    for key, value in roles.items():
        if key.endswith("CallIds") and isinstance(value, list):
            role = key[:-7]
            for evidence_id in value:
                by_evidence[str(evidence_id)].add(role)
        elif key == "matchedExpressionIds" and isinstance(value, list):
            for evidence_id in value:
                by_evidence[str(evidence_id)].add("matchedExpression")
    for evidence_id in instance.get("evidenceIds", []):
        if str(evidence_id) not in by_evidence:
            by_evidence[str(evidence_id)].add("evidence")
    return {evidence_id: sorted(items) for evidence_id, items in by_evidence.items()}


def ensure_pattern_schema(session, evidence_labels: Iterable[str] = ()) -> None:
    statements = [
        "CREATE CONSTRAINT pattern_instance_id IF NOT EXISTS FOR (p:PatternInstance) REQUIRE p.id IS UNIQUE",
        "CREATE CONSTRAINT pattern_rule_id IF NOT EXISTS FOR (p:PatternRule) REQUIRE p.id IS UNIQUE",
        "CREATE CONSTRAINT pattern_run_id IF NOT EXISTS FOR (p:PatternExtractionRun) REQUIRE p.runId IS UNIQUE",
        "CREATE INDEX pattern_instance_target IF NOT EXISTS FOR (p:PatternInstance) ON (p.target)",
        "CREATE INDEX pattern_instance_pattern IF NOT EXISTS FOR (p:PatternInstance) ON (p.patternId)",
        "CREATE INDEX pattern_instance_scope_fn IF NOT EXISTS FOR (p:PatternInstance) ON (p.scopeFnStableId)",
        "CREATE INDEX pattern_rule_target IF NOT EXISTS FOR (p:PatternRule) ON (p.target)",
        "CREATE INDEX pattern_fn_stable_id IF NOT EXISTS FOR (f:Fn) ON (f.stableId)",
    ]
    for label in sorted(set(evidence_labels)):
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", label):
            raise ValueError(f"Invalid evidence label: {label}")
        statements.append(
            f"CREATE INDEX pattern_evidence_{label.lower()} IF NOT EXISTS FOR (e:`{label}`) ON (e.stableId)"
        )
    for statement in statements:
        session.run(statement).consume()


def write_target_to_graph(
    driver, database: str, target: str, summary: dict[str, Any],
    instances: list[dict[str, Any]], library: dict[str, Any],
    *, batch_size: int = 1000,
) -> dict[str, Any]:
    """Replace the target's pattern subgraph with the newly discovered annotations."""
    run_id = f"pattern-run:{target}:{uuid.uuid4().hex}"
    started_at = utc_now()
    write_started = time.monotonic()
    expected_evidence_roles = 0
    evidence_labels = sorted({
        item["kind"] for instance in instances for item in instance.get("evidence", [])
        if item.get("kind")
    })
    with driver.session(database=database, notifications_min_severity="OFF") as session:
        analysis = session.run("CALL dbms.components() YIELD versions RETURN versions[0] AS version").data()
        neo4j_version = analysis[0]["version"] if analysis else "unknown"
        ensure_pattern_schema(session, evidence_labels)
        for statement in (
            "MATCH (p:PatternInstance {target: $target}) DETACH DELETE p",
            "MATCH (r:PatternExtractionRun {target: $target}) DETACH DELETE r",
            "MATCH (r:PatternRule {target: $target}) DETACH DELETE r",
        ):
            session.run(statement, target=target).consume()
        session.run(
            """
            CREATE (r:PatternExtractionRun {
              runId: $runId, target: $target, status: 'running',
              extractorVersion: $extractorVersion,
              libraryId: $libraryId, libraryVersion: $libraryVersion,
              startedAt: $startedAt, sourceProvenanceId: $sourceProvenanceId
            })
            """,
            runId=run_id, target=target, extractorVersion=EXTRACTOR_VERSION,
            libraryId=library["id"], libraryVersion=library["version"], startedAt=started_at,
            sourceProvenanceId=(summary.get("sourceGraph", {}).get("provenance") or {}).get("id") or "",
        ).consume()
        rule_rows = [{
            "id": _rule_node_id(target, library, rule["id"]),
            "ruleId": rule["id"], "category": rule["category"], "title": rule["title"],
            "description": rule["description"], "detector": rule["detector"],
            "appliesTo": list(rule["appliesTo"]), "version": 1,
        } for rule in library["rules"] if target in rule["appliesTo"]]
        session.run(
            """
            UNWIND $rows AS row
            CREATE (:PatternRule {
              id: row.id, target: $target, ruleId: row.ruleId,
              libraryId: $libraryId, libraryVersion: $libraryVersion,
              category: row.category, title: row.title, description: row.description,
              detector: row.detector, appliesTo: row.appliesTo, version: row.version,
              runId: $runId
            })
            """,
            rows=rule_rows, target=target, libraryId=library["id"], libraryVersion=library["version"], runId=run_id,
        ).consume()
        instance_keys: list[dict[str, str]] = []
        for category, label in (("algorithm", "AlgorithmInstance"), ("design-pattern", "DesignPatternInstance")):
            category_rows = []
            for instance in instances:
                if instance["category"] != category:
                    continue
                scope = instance["scope"]
                category_rows.append({
                    "id": instance["id"], "patternId": instance["patternId"],
                    "category": instance["category"], "title": instance["title"],
                    "ruleId": instance["ruleId"], "ruleNodeId": _rule_node_id(target, library, instance["ruleId"]),
                    "scopeFnStableId": scope["fnStableId"], "scopeFnName": scope.get("fnName") or "",
                    "scopeFile": scope.get("file") or "", "scopeStartLine": int(scope.get("startLine") or 0),
                    "rolesJson": _json_text(instance.get("roles") or {}),
                    "derivationJson": _json_text(instance.get("derivation") or {}),
                    "evidenceCount": len(instance.get("evidenceIds") or []),
                })
            instance_keys.extend({"id": row["id"], "fnStableId": row["scopeFnStableId"]} for row in category_rows)
            query = f"""
            MATCH (run:PatternExtractionRun {{runId: $runId}})
            UNWIND $rows AS row
            MATCH (rule:PatternRule {{id: row.ruleNodeId}})
            CREATE (i:PatternInstance:{label} {{
              id: row.id, target: $target, patternId: row.patternId,
              category: row.category, title: row.title, ruleId: row.ruleId,
              scopeFnStableId: row.scopeFnStableId, scopeFnName: row.scopeFnName,
              scopeFile: row.scopeFile, scopeStartLine: row.scopeStartLine,
              rolesJson: row.rolesJson, derivationJson: row.derivationJson,
              evidenceCount: row.evidenceCount,
              extractorVersion: $extractorVersion,
              libraryId: $libraryId, libraryVersion: $libraryVersion,
              runId: $runId
            }})
            CREATE (run)-[:PRODUCED]->(i)
            CREATE (i)-[:INSTANCE_OF]->(rule)
            """
            for batch in _batches(category_rows, batch_size):
                session.run(query, rows=batch, runId=run_id, target=target, extractorVersion=EXTRACTOR_VERSION,
                            libraryId=library["id"], libraryVersion=library["version"]).consume()

        for batch in _batches(instance_keys, batch_size):
            session.run(
                """
                UNWIND $rows AS row
                MATCH (fn:Fn {stableId: row.fnStableId})
                MATCH (i:PatternInstance {id: row.id})
                CREATE (fn)-[:HAS_PATTERN]->(i)
                """,
                rows=batch,
            ).consume()

        by_kind: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for instance in instances:
            role_map = _evidence_roles(instance)
            evidence_kind = {item["stableId"]: item.get("kind") for item in instance.get("evidence", [])}
            for evidence_id in instance.get("evidenceIds", []):
                kind = evidence_kind.get(evidence_id) or "Call"
                if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", kind):
                    raise ValueError(f"Invalid evidence label: {kind}")
                for role in role_map.get(evidence_id, ["evidence"]):
                    by_kind[kind].append({
                        "instanceId": instance["id"], "evidenceId": evidence_id,
                        "role": role, "kind": kind,
                    })
                    expected_evidence_roles += 1
        for kind, rows in sorted(by_kind.items()):
            query = f"""
            UNWIND $rows AS row
            MATCH (i:PatternInstance {{id: row.instanceId}})
            MATCH (e:`{kind}` {{stableId: row.evidenceId}})
            MERGE (i)-[r:EVIDENCE {{role: row.role}}]->(e)
            """
            for batch in _batches(rows, batch_size):
                session.run(query, rows=batch).consume()

        counts = session.run(
            "MATCH (r:PatternExtractionRun {runId: $runId})-[:PRODUCED]->(i:PatternInstance) RETURN count(i) AS instances",
            runId=run_id,
        ).single()["instances"]
        has_pattern_count = session.run(
            "MATCH (:Fn)-[:HAS_PATTERN]->(i:PatternInstance {runId: $runId}) RETURN count(i) AS count",
            runId=run_id,
        ).single()["count"]
        evidence_rel_count = session.run(
            "MATCH (:PatternInstance {runId: $runId})-[r:EVIDENCE]->() RETURN count(r) AS count",
            runId=run_id,
        ).single()["count"]
        if counts != len(instances):
            raise RuntimeError(f"{target}: expected {len(instances)} graph instances, wrote {counts}")
        if has_pattern_count != len(instances):
            raise RuntimeError(f"{target}: expected {len(instances)} HAS_PATTERN edges, wrote {has_pattern_count}")
        if evidence_rel_count != expected_evidence_roles:
            raise RuntimeError(f"{target}: expected {expected_evidence_roles} EVIDENCE roles, wrote {evidence_rel_count}")
        duration_ms = int(round((time.monotonic() - write_started) * 1000))
        session.run(
            """
            MATCH (r:PatternExtractionRun {runId: $runId})
            SET r.status = 'completed', r.finishedAt = $finishedAt, r.durationMs = $durationMs,
                r.countsJson = $countsJson, r.instancesWritten = $instances,
                r.evidenceRelationships = $evidenceRelationships,
                r.discoveryDurationMs = $discoveryDurationMs
            """,
            runId=run_id, finishedAt=utc_now(), durationMs=duration_ms,
            countsJson=_json_text(summary["counts"]), instances=counts,
            evidenceRelationships=evidence_rel_count, discoveryDurationMs=summary.get("durationMs"),
        ).consume()
        summary["graph"] = {
            "database": database, "runId": run_id, "status": "completed",
            "neo4jVersion": neo4j_version, "instances": counts,
            "hasPatternRelationships": has_pattern_count,
            "evidenceRelationships": evidence_rel_count,
            "ruleNodes": len(rule_rows), "writeDurationMs": duration_ms,
        }
        return summary


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=["web-ts", "macos-swift", "all"], default="all")
    parser.add_argument("--library", type=Path, default=DEFAULT_LIBRARY)
    parser.add_argument("--neo4j-env-file", type=Path, default=DEFAULT_ENV_FILE)
    args = parser.parse_args()
    library = load_library(args.library.resolve())
    targets = TARGET_ORDER if args.target == "all" else (args.target,)
    driver = open_driver(args.neo4j_env_file)
    try:
        for target in targets:
            summary, instances = discover_target(driver, NEO4J_DATABASES[target], target, library)
            written = write_target_to_graph(
                driver, NEO4J_DATABASES[target], target, summary, instances, library,
            )
            print(json.dumps({
                "target": target, "instances": len(instances),
                "functionsMatched": summary["counts"]["functionsMatched"],
                "durationMs": summary["durationMs"], "writeDurationMs": written["graph"]["writeDurationMs"],
                "database": written["graph"]["database"], "runId": written["graph"]["runId"],
                "evidenceRelationships": written["graph"]["evidenceRelationships"],
            }, ensure_ascii=False), flush=True)
    finally:
        driver.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
