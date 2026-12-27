"""Apply a real Swift 5.10 compiler typechecked-call overlay for Linux-safe modules.

Only modules that actually pass ``swiftc -typecheck`` in the Swift 5.10 Linux
container are included. The overlay records a semantic-check node and
compiler-resolved call targets (including generic substitution markers).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import tempfile
from collections import defaultdict
from pathlib import Path

import duckdb
from neo4j import GraphDatabase

ROOT = Path(__file__).resolve().parents[3]
LOGS = ROOT.parent / "graphKoda-data" / "telegram-macos" / "logs"
SOURCE_ROOT = ROOT.parent / "telegram-macos"
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_ENV = ROOT / "graph" / ".env"
COMPILER = "Swift 5.10 (swift:5.10 Linux container)"
def expand_source_globs(patterns):
    files = set()
    for pattern in patterns:
        for path in SOURCE_ROOT.glob(pattern):
            if path.is_file():
                files.add(path.relative_to(SOURCE_ROOT).as_posix())
    return sorted(files)


MODULES = [
    {
        "name": "ChatHistoryChanges",
        "ast": LOGS / "swift-semantic-chat-history.ast.txt",
        "files": [
            "packages/ChatHistoryPosition/Sources/ChatHistoryChanges/HistoryChangeClassifier.swift",
            "packages/ChatHistoryPosition/Sources/ChatHistoryChanges/HistoryChangeEvent.swift",
            "packages/ChatHistoryPosition/Sources/ChatHistoryChanges/HistoryMotionPlanner.swift",
            "packages/ChatHistoryPosition/Sources/ChatHistoryChanges/HistoryChangeRow.swift",
        ],
    },
    {
        "name": "MTProtoRustEngineMapping",
        "ast": LOGS / "swift-semantic-mtproto.ast.txt",
        "files": [
            "submodules/telegram-ios/submodules/MTProtoRustEngine/Sources/MTProtoRustEngineMapping/RustEngineMapping.swift",
        ],
    },
    {
        "name": "XMLCoder",
        "ast": LOGS / "swift-semantic-xmlcoder.ast.txt",
        "files": expand_source_globs([
            "submodules/telegram-ios/third-party/XMLCoder/Sources/Auxiliaries/*.swift",
            "submodules/telegram-ios/third-party/XMLCoder/Sources/Auxiliaries/Box/*.swift",
            "submodules/telegram-ios/third-party/XMLCoder/Sources/Encoder/*.swift",
            "submodules/telegram-ios/third-party/XMLCoder/Sources/Decoder/*.swift",
        ]),
        "targetModules": ["Auxiliaries", "Decoder", "Encoder"],
    },
    {
        "name": "Candidate",
        "ast": LOGS / "swift-semantic-candidate.ast.txt",
        "files": [
            "tools/perflab/TextLayoutLab/Experiments/LineRangeIndex.swift",
            "tools/perflab/TextLayoutLab/Sources/Candidate/RangeBench.swift",
        ],
    },
    {
        "name": "LoomWireBytes",
        "ast": LOGS / "swift-semantic-loomwirebytes.ast.txt",
        "compiler": "Swift 6.2 (swift:6.2 Linux container)",
        "files": expand_source_globs(["packages/Loom/Sources/LoomWireBytes/*.swift"]),
    },
    {
        "name": "LoomAudioPayload",
        "ast": LOGS / "swift-semantic-loomaudiopayload.ast.txt",
        "compiler": "Swift 6.2 (swift:6.2 Linux container)",
        "files": expand_source_globs(["packages/Loom/Sources/LoomAudioPayload/*.swift"]),
    },
]
REL_TYPES = [
    "SEMANTIC_CHECK_OF_MODULE", "SEMANTIC_CALL_TARGET",
    "SEMANTIC_MEMBER_TARGET", "SEMANTIC_MEMBER_USE_IN_FN",
]


def load_env(path: Path) -> dict[str, str]:
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def parse_facts(catalog: Path):
    files = {file for spec in MODULES for file in spec["files"]}
    con = duckdb.connect(str(catalog), read_only=True)
    fn_rows = con.execute(
        """SELECT stable_id, json_extract_string(props_json, '$.repoRelativePath'),
                  CAST(json_extract_string(props_json, '$.startLine') AS INTEGER),
                  json_extract_string(props_json, '$.name'),
                  CAST(json_extract_string(props_json, '$.endLine') AS INTEGER)
           FROM canonical_entities WHERE list_contains(labels, 'Fn')"""
    ).fetchall()
    call_rows = con.execute(
        """SELECT stable_id, json_extract_string(props_json, '$.repoRelativePath'),
                  CAST(json_extract_string(props_json, '$.startLine') AS INTEGER),
                  CAST(json_extract_string(props_json, '$.startColumn') AS INTEGER)
           FROM canonical_entities WHERE list_contains(labels, 'Call')"""
    ).fetchall()
    module_rows = con.execute(
        """SELECT stable_id, json_extract_string(props_json, '$.name')
           FROM canonical_entities WHERE list_contains(labels, 'SwiftModule')"""
    ).fetchall()
    member_rows = con.execute(
        """SELECT stable_id, json_extract_string(props_json, '$.repoRelativePath'),
                  CAST(json_extract_string(props_json, '$.startLine') AS INTEGER),
                  json_extract_string(props_json, '$.name'),
                  CASE WHEN list_contains(labels, 'PropertyDeclaration') THEN 'PropertyDeclaration'
                       WHEN list_contains(labels, 'Fn') THEN 'Fn'
                       ELSE NULL END AS member_kind
           FROM canonical_entities
           WHERE list_contains(labels, 'PropertyDeclaration') OR list_contains(labels, 'Fn')"""
    ).fetchall()
    con.close()
    fn_by_line = defaultdict(list)
    fn_ranges = defaultdict(list)
    for stable_id, path, line, name, end_line in fn_rows:
        if path in files:
            fn_by_line[(path, int(line))].append((stable_id, name))
            fn_ranges[path].append((int(line), int(end_line), stable_id))
    member_by_line = defaultdict(list)
    for stable_id, path, line, name, member_kind in member_rows:
        if path in files and member_kind:
            member_by_line[(path, int(line))].append((stable_id, member_kind, name))
    calls_by_start = defaultdict(list)
    for stable_id, path, line, column in call_rows:
        if path in files:
            calls_by_start[(path, int(line), int(column))].append(stable_id)
    module_ids = {name: stable_id for stable_id, name in module_rows}
    nodes, edges = [], []
    seen_edges = set()
    stats = {}
    for spec in MODULES:
        compiler = spec.get("compiler", COMPILER)
        lines = spec["ast"].read_text(encoding="utf-16").splitlines()
        module_calls = 0
        module_generic = 0
        module_targets = set()
        module_member_uses = 0
        module_member_targets = set()
        for index, line in enumerate(lines):
            if "(call_expr " not in line:
                continue
            indent = len(line) - len(line.lstrip())
            range_match = re.search(r"range=\[([^\]]+)\]", line)
            if not range_match:
                continue
            start = range_match.group(1).split(" - ")[0]
            start_match = re.match(r"^(.*):(\d+):(\d+)$", start)
            if not start_match:
                continue
            path, start_line, start_col = start_match.group(1), int(start_match.group(2)), int(start_match.group(3))
            if path not in spec["files"]:
                continue
            type_match = re.search(r"""type=['"]([^'"]*)['"]""", line)
            return_type = type_match.group(1) if type_match else None
            decl = None
            generic_substitution = None
            for child_line in lines[index + 1:]:
                child_indent = len(child_line) - len(child_line.lstrip())
                if child_indent <= indent:
                    break
                if ("(declref_expr " in child_line or "(member_ref_expr " in child_line
                        or "(overloaded_decl_ref_expr " in child_line):
                    raw_decl_match = re.search(r'decl=(?:"([^"]+)"|([^\s]+))', child_line)
                    raw_decl = (raw_decl_match.group(1) or raw_decl_match.group(2)) if raw_decl_match else None
                    decl_match = re.search(r"@(.+):(\d+):(\d+)$", raw_decl) if raw_decl else None
                    if decl_match:
                        decl = (decl_match.group(1), int(decl_match.group(2)))
                        if "substitution_map" in child_line:
                            tail = child_line.split("substitution_map", 1)[1]
                            tail = tail.split("function_ref=", 1)[0].strip()
                            generic_substitution = ("substitution_map" + tail)[:500]
                    break
            if not decl:
                continue
            candidates = fn_by_line.get((decl[0], decl[1]), [])
            if len(candidates) != 1:
                continue
            target_id = candidates[0][0]
            call_ids = (calls_by_start.get((path, start_line, start_col))
                        or calls_by_start.get((path, start_line, start_col - 1))
                        or calls_by_start.get((path, start_line, start_col + 1)))
            if not call_ids:
                continue
            key = (call_ids[0], target_id)
            if key in seen_edges:
                continue
            seen_edges.add(key)
            props = {
                "returnType": return_type, "compiler": compiler,
                "resolution": "swiftc-typechecked",
                "source": "swift-semantic-compiler",
            }
            if generic_substitution:
                props["genericSubstitution"] = generic_substitution
                module_generic += 1
            edges.append({
                "fromId": call_ids[0], "toId": target_id, "type": "SEMANTIC_CALL_TARGET",
                "fromLabel": "Call", "toLabel": "Fn", "props": props,
            })
            module_calls += 1
            module_targets.add(target_id)
        seen_member_uses = set()
        for line in lines:
            stripped = line.lstrip()
            if not stripped.startswith("(member_ref_expr ") or "member_ref_expr implicit" in stripped:
                continue
            range_match = re.search(r"range=\[([^\]]+)\]", line)
            if not range_match:
                continue
            left, right = (part.strip() for part in range_match.group(1).split(" - ", 1))
            start_match = re.match(r"^(.*):(\d+):(\d+)$", left)
            end_match = re.match(r"^(?:(.*):)?(\d+):(\d+)$", right)
            if not start_match or not end_match:
                continue
            path = start_match.group(1)
            if path not in spec["files"]:
                continue
            sline, scol = int(start_match.group(2)), int(start_match.group(3))
            eline, ecol = int(end_match.group(2)), int(end_match.group(3))
            raw_decl_match = re.search(r'decl=(?:"([^"]+)"|([^\s]+))', line)
            raw_decl = (raw_decl_match.group(1) or raw_decl_match.group(2)) if raw_decl_match else None
            decl_match = re.search(r"@(.+):(\d+):(\d+)$", raw_decl) if raw_decl else None
            if not decl_match:
                continue
            candidates = member_by_line.get((decl_match.group(1), int(decl_match.group(2))), [])
            if len(candidates) != 1:
                continue
            target_id, target_kind, member_name = candidates[0]
            use_id = f"swift-semantic-member-use:{path}:{sline}:{scol}:{eline}:{ecol}"
            if use_id in seen_member_uses:
                continue
            seen_member_uses.add(use_id)
            type_match = re.search(r"""type=['"]([^'"]*)['"]""", line)
            member_type = type_match.group(1) if type_match else None
            owner_candidates = [
                (end - start, target)
                for start, end, target in fn_ranges.get(path, [])
                if start <= sline <= end
            ]
            owner_id = min(owner_candidates)[1] if owner_candidates else None
            nodes.append({
                "id": use_id,
                "labels": ["SwiftSemanticMemberUse", "SemanticMemberUse", "CodeEntity"],
                "props": {
                    "id": use_id, "memberName": member_name, "targetStableId": target_id,
                    "targetKind": target_kind, "memberType": member_type,
                    "file": path, "startLine": sline, "startColumn": scol,
                    "endLine": eline, "endColumn": ecol,
                    "compiler": compiler, "resolution": "swiftc-typechecked",
                    "source": "swift-semantic-compiler",
                },
            })
            edges.append({
                "fromId": use_id, "toId": target_id, "type": "SEMANTIC_MEMBER_TARGET",
                "fromLabel": "SwiftSemanticMemberUse", "toLabel": target_kind,
                "props": {"memberType": member_type, "compiler": compiler, "source": "swift-semantic-compiler"},
            })
            if owner_id:
                edges.append({
                    "fromId": use_id, "toId": owner_id, "type": "SEMANTIC_MEMBER_USE_IN_FN",
                    "fromLabel": "SwiftSemanticMemberUse", "toLabel": "Fn",
                    "props": {"compiler": compiler, "source": "swift-semantic-compiler"},
                })
            module_member_uses += 1
            module_member_targets.add(target_id)
        check_id = f"swift-semantic-check:{spec['name']}"
        nodes.append({
            "id": check_id,
            "labels": ["SwiftSemanticCheck", "SemanticCheck", "CodeEntity"],
            "props": {
                "id": check_id, "moduleName": spec["name"], "compiler": compiler,
                "status": "typechecked", "fileCount": len(spec["files"]),
                "semanticCallTargets": module_calls, "uniqueTargets": len(module_targets),
                "genericSubstitutionCalls": module_generic,
                "semanticMemberUses": module_member_uses,
                "semanticMemberTargets": len(module_member_targets),
                "source": "swift-semantic-compiler",
            },
        })
        target_modules = spec.get("targetModules", [spec["name"]])
        for target_module in target_modules:
            module_id = module_ids.get(target_module)
            if module_id:
                edges.append({
                    "fromId": check_id, "toId": module_id, "type": "SEMANTIC_CHECK_OF_MODULE",
                    "fromLabel": "SwiftSemanticCheck", "toLabel": "SwiftModule",
                "props": {"compiler": compiler, "source": "swift-semantic-compiler"},
                })
        stats[spec["name"]] = {
            "semanticCallTargets": module_calls, "uniqueTargets": len(module_targets),
            "genericSubstitutionCalls": module_generic,
            "semanticMemberUses": module_member_uses,
            "semanticMemberTargets": len(module_member_targets),
        }
    return nodes, edges, stats


def patch_catalog(catalog: Path, nodes: list[dict], edges: list[dict]):
    parquet_dir = catalog.parent / "function-flow-parquet"
    nodes_path = parquet_dir / "nodes.parquet"
    rels_path = parquet_dir / "relationships.parquet"
    temp_dir = Path(tempfile.mkdtemp(prefix="swift-semantic-patch-"))
    temp_nodes = temp_dir / "nodes.parquet"
    temp_rels = temp_dir / "rels.parquet"
    con = duckdb.connect(str(temp_dir / "work.duckdb"))
    try:
        con.execute("SET memory_limit='8GB'")
        con.execute("CREATE TABLE nodes AS SELECT * FROM read_parquet(?)", [str(nodes_path)])
        con.execute("CREATE TABLE rels AS SELECT * FROM read_parquet(?)", [str(rels_path)])
        con.execute("DELETE FROM nodes WHERE stable_id LIKE 'swift-semantic-check:%' OR stable_id LIKE 'swift-semantic-member-use:%'")
        con.execute("DELETE FROM rels WHERE rel_type IN ('SEMANTIC_CHECK_OF_MODULE','SEMANTIC_CALL_TARGET','SEMANTIC_MEMBER_TARGET','SEMANTIC_MEMBER_USE_IN_FN')")
        provenance_id = con.execute("SELECT id FROM read_parquet(?) LIMIT 1", [str(parquet_dir / "provenance.parquet")]).fetchone()[0]
        con.execute("CREATE TEMP TABLE new_nodes (stable_id VARCHAR, labels VARCHAR[], props_json VARCHAR, provenance_id VARCHAR)")
        con.executemany(
            "INSERT INTO new_nodes VALUES (?, ?, ?, ?)",
            [(node["id"], node["labels"], json.dumps(node["props"], ensure_ascii=False, separators=(",", ":")), provenance_id) for node in nodes],
        )
        con.execute("INSERT INTO nodes SELECT * FROM new_nodes")
        con.execute("CREATE TEMP TABLE raw_edges (from_id VARCHAR, to_id VARCHAR, rel_type VARCHAR, props_json VARCHAR)")
        con.executemany(
            "INSERT INTO raw_edges VALUES (?, ?, ?, ?)",
            [(edge["fromId"], edge["toId"], edge["type"], json.dumps(edge["props"], ensure_ascii=False, separators=(",", ":"))) for edge in edges],
        )
        con.execute("""CREATE TEMP TABLE valid_edges AS
                       SELECT DISTINCT ON (r.from_id, r.rel_type, r.to_id) r.*
                       FROM raw_edges r JOIN nodes a ON a.stable_id=r.from_id JOIN nodes b ON b.stable_id=r.to_id
                       ORDER BY r.from_id, r.rel_type, r.to_id""")
        con.execute("""INSERT INTO rels
                       SELECT from_id || chr(0) || rel_type || chr(0) || to_id, from_id, to_id, rel_type, props_json, ? FROM valid_edges""", [provenance_id])
        node_count = con.execute("SELECT count(*) FROM nodes").fetchone()[0]
        rel_count = con.execute("SELECT count(*) FROM rels").fetchone()[0]
        con.execute(f"COPY nodes TO '{str(temp_nodes).replace(chr(39), chr(39)*2)}' (FORMAT PARQUET)")
        con.execute(f"COPY rels TO '{str(temp_rels).replace(chr(39), chr(39)*2)}' (FORMAT PARQUET)")
    finally:
        con.close()
    os.replace(temp_nodes, nodes_path)
    os.replace(temp_rels, rels_path)
    cat = duckdb.connect(str(catalog))
    try:
        cat.execute("UPDATE staging_stats SET value = ? WHERE name = 'canonicalEntities'", [node_count])
        cat.execute("UPDATE staging_stats SET value = ? WHERE name = 'canonicalRelationships'", [rel_count])
    finally:
        cat.close()
    shutil.rmtree(temp_dir, ignore_errors=True)
    print(json.dumps({"semanticChecks": len(nodes), "semanticEdges": len(edges), "canonicalNodes": node_count, "canonicalRelationships": rel_count}, ensure_ascii=False), flush=True)


def patch_neo4j(nodes: list[dict], edges: list[dict], env_file: Path) -> None:
    env = load_env(env_file)
    driver = GraphDatabase.driver(
        env["NEO4J_URI"],
        auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )
    try:
        with driver.session(database="telegram-macos", notifications_min_severity="OFF") as session:
            session.run("CREATE CONSTRAINT swift_semantic_check_id IF NOT EXISTS FOR (n:SwiftSemanticCheck) REQUIRE n.stableId IS UNIQUE").consume()
            session.run("CREATE CONSTRAINT swift_semantic_member_use_id IF NOT EXISTS FOR (n:SwiftSemanticMemberUse) REQUIRE n.stableId IS UNIQUE").consume()
            for rel_type in REL_TYPES:
                while True:
                    removed = session.run(f"MATCH ()-[r:`{rel_type}`]->() WITH r LIMIT 10000 DELETE r RETURN count(*) AS n").single()["n"]
                    if removed == 0:
                        break
            session.run("MATCH (n:SwiftSemanticCheck) DETACH DELETE n").consume()
            session.run("MATCH (n:SwiftSemanticMemberUse) DETACH DELETE n").consume()
            for start in range(0, len(nodes), 5000):
                chunk = nodes[start:start + 5000]
                checks = [node for node in chunk if "SwiftSemanticCheck" in node["labels"]]
                uses = [node for node in chunk if "SwiftSemanticMemberUse" in node["labels"]]
                if checks:
                    session.run(
                        "UNWIND $rows AS row CREATE (n:SwiftSemanticCheck:SemanticCheck:CodeEntity) SET n = row",
                        rows=[{**node["props"], "stableId": node["id"]} for node in checks],
                    ).consume()
                if uses:
                    session.run(
                        "UNWIND $rows AS row CREATE (n:SwiftSemanticMemberUse:SemanticMemberUse:CodeEntity) SET n = row",
                        rows=[{**node["props"], "stableId": node["id"]} for node in uses],
                    ).consume()
            groups = defaultdict(list)
            for edge in edges:
                groups[(edge["type"], edge["fromLabel"], edge["toLabel"])].append(edge)
            for (edge_type, from_label, to_label), group in groups.items():
                for start in range(0, len(group), 5000):
                    rows = [{"fromId": e["fromId"], "toId": e["toId"], "props": e["props"]} for e in group[start:start + 5000]]
                    session.run(
                        f"""UNWIND $rows AS row
                            MATCH (a:`{from_label}` {{stableId: row.fromId}})
                            MATCH (b:`{to_label}` {{stableId: row.toId}})
                            CREATE (a)-[r:`{edge_type}`]->(b) SET r += row.props""",
                        rows=rows,
                    ).consume()
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=DEFAULT_CATALOG)
    parser.add_argument("--neo4j-env-file", type=Path, default=DEFAULT_ENV)
    parser.add_argument("--duckdb-only", action="store_true")
    parser.add_argument("--neo4j-only", action="store_true")
    args = parser.parse_args()
    nodes, edges, stats = parse_facts(args.catalog.resolve())
    if not args.neo4j_only:
        patch_catalog(args.catalog.resolve(), nodes, edges)
    if not args.duckdb_only:
        patch_neo4j(nodes, edges, args.neo4j_env_file.resolve())
        print("Neo4j Swift semantic checks/call targets applied", flush=True)
    print(json.dumps(stats, ensure_ascii=False))


if __name__ == "__main__":
    main()
