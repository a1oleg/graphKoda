"""Materialize syntactic overload groups and candidate sets.

Groups functions by enclosing owner type (or owner name) and declaration name.
Ambiguous calls whose enclosing function is in a known owner type receive
OVERLOAD_CANDIDATE edges to same-owner/same-name functions. This is a candidate
superset, not a type-checked overload choice.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import tempfile
from collections import defaultdict
from pathlib import Path

import duckdb
from neo4j import GraphDatabase

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_ENV = ROOT / "graph" / ".env"
REL_TYPES = ["HAS_OVERLOAD_MEMBER", "OVERLOAD_CANDIDATE"]


def load_env(path: Path) -> dict[str, str]:
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def build_data(catalog: Path):
    con = duckdb.connect(str(catalog), read_only=True)
    rows = con.execute(
        """SELECT stable_id,
                  json_extract_string(props_json, '$.name') AS fn_name,
                  coalesce(json_extract_string(props_json, '$.ownerTypeStableId'),
                           json_extract_string(props_json, '$.ownerType'),
                           '<global>') AS owner_key,
                  json_extract_string(props_json, '$.ownerType') AS owner_name,
                  json_extract_string(props_json, '$.isStatic') AS is_static,
                  json_extract_string(props_json, '$.callableKind') AS callable_kind
           FROM canonical_entities WHERE list_contains(labels, 'Fn')"""
    ).fetchall()
    calls = con.execute(
        """SELECT c.stable_id, json_extract_string(c.props_json, '$.name') AS call_name,
                  f.stable_id AS parent_fn,
                  json_extract_string(f.props_json, '$.ownerTypeStableId') AS owner_key
           FROM canonical_entities c
           JOIN canonical_entities f
             ON f.stable_id = json_extract_string(c.props_json, '$.parentFnStableId')
            AND list_contains(f.labels, 'Fn')
           WHERE list_contains(c.labels, 'Call')
             AND json_extract_string(c.props_json, '$.resolutionStatus') = 'ambiguous'"""
    ).fetchall()
    con.close()
    groups = defaultdict(list)
    for fn_id, fn_name, owner_key, owner_name, is_static, callable_kind in rows:
        if not fn_name:
            continue
        groups[(owner_key, fn_name)].append({
            "id": fn_id, "name": fn_name, "ownerKey": owner_key,
            "ownerName": owner_name, "isStatic": is_static, "callableKind": callable_kind,
        })
    nodes, edges = [], []
    group_members = {}
    for (owner_key, fn_name), members in groups.items():
        if len(members) <= 1:
            continue
        digest = hashlib.sha1(f"{owner_key}\x00{fn_name}".encode("utf-8")).hexdigest()[:20]
        group_id = f"swift-overload-group:{digest}"
        owner_name = next((m["ownerName"] for m in members if m["ownerName"]), None)
        props = {
            "id": group_id, "name": fn_name, "ownerKey": owner_key,
            "ownerName": owner_name, "memberCount": len(members),
            "resolution": "syntactic-group", "source": "swift-overload-syntax",
        }
        nodes.append({"id": group_id, "labels": ["SwiftOverloadGroup", "OverloadGroup", "CodeEntity"], "props": props})
        for member in sorted(members, key=lambda item: item["id"]):
            group_members[member["id"]] = group_id
            edges.append({
                "fromId": group_id, "toId": member["id"], "type": "HAS_OVERLOAD_MEMBER",
                "fromLabel": "SwiftOverloadGroup", "toLabel": "Fn",
                "props": {
                    "isStatic": member["isStatic"] == "true",
                    "callableKind": member["callableKind"],
                    "source": "swift-overload-syntax",
                },
            })
    by_owner_name = defaultdict(list)
    for (owner_key, fn_name), members in groups.items():
        by_owner_name[(owner_key, fn_name)].extend(m["id"] for m in members)
    candidates = 0
    for call_id, call_name, parent_fn, owner_key in calls:
        if not owner_key:
            continue
        targets = by_owner_name.get((owner_key, call_name), [])
        if not targets:
            continue
        for target in sorted(set(targets)):
            edges.append({
                "fromId": call_id, "toId": target, "type": "OVERLOAD_CANDIDATE",
                "fromLabel": "Call", "toLabel": "Fn",
                "props": {
                    "ownerKey": owner_key, "name": call_name,
                    "resolution": "syntactic-owner-name-candidate",
                    "source": "swift-overload-syntax",
                },
            })
            candidates += 1
    return nodes, edges, candidates


def patch_catalog(catalog: Path, nodes: list[dict], edges: list[dict]):
    parquet_dir = catalog.parent / "function-flow-parquet"
    nodes_path = parquet_dir / "nodes.parquet"
    rels_path = parquet_dir / "relationships.parquet"
    temp_dir = Path(tempfile.mkdtemp(prefix="swift-overload-patch-"))
    temp_nodes = temp_dir / "nodes.parquet"
    temp_rels = temp_dir / "rels.parquet"
    con = duckdb.connect(str(temp_dir / "work.duckdb"))
    try:
        con.execute("SET memory_limit='8GB'")
        con.execute("CREATE TABLE nodes AS SELECT * FROM read_parquet(?)", [str(nodes_path)])
        con.execute("CREATE TABLE rels AS SELECT * FROM read_parquet(?)", [str(rels_path)])
        con.execute("DELETE FROM nodes WHERE stable_id LIKE 'swift-overload-group:%'")
        con.execute("DELETE FROM rels WHERE rel_type IN ('HAS_OVERLOAD_MEMBER','OVERLOAD_CANDIDATE')")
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
        allowed = set(con.execute("SELECT from_id, to_id, rel_type FROM valid_edges").fetchall())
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
    seen = set()
    valid_edges = []
    for edge in edges:
        key = (edge["fromId"], edge["toId"], edge["type"])
        if key in allowed and key not in seen:
            seen.add(key)
            valid_edges.append(edge)
    print(json.dumps({"overloadGroups": len(nodes), "edges": len(valid_edges), "canonicalNodes": node_count, "canonicalRelationships": rel_count}, ensure_ascii=False), flush=True)
    return valid_edges


def patch_neo4j(nodes: list[dict], edges: list[dict], env_file: Path) -> None:
    env = load_env(env_file)
    driver = GraphDatabase.driver(
        env["NEO4J_URI"], auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )
    try:
        with driver.session(database="telegram-macos", notifications_min_severity="OFF") as session:
            session.run("CREATE CONSTRAINT swift_overload_group_id IF NOT EXISTS FOR (n:SwiftOverloadGroup) REQUIRE n.stableId IS UNIQUE").consume()
            for rel_type in REL_TYPES:
                while True:
                    removed = session.run(f"MATCH ()-[r:`{rel_type}`]->() WITH r LIMIT 10000 DELETE r RETURN count(*) AS n").single()["n"]
                    if removed == 0:
                        break
            session.run("MATCH (n:SwiftOverloadGroup) DETACH DELETE n").consume()
            for start in range(0, len(nodes), 5000):
                rows = [{**node["props"], "stableId": node["id"]} for node in nodes[start:start + 5000]]
                session.run("UNWIND $rows AS row CREATE (n:SwiftOverloadGroup:OverloadGroup:CodeEntity) SET n = row", rows=rows).consume()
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
    nodes, edges, candidates = build_data(args.catalog.resolve())
    if not args.neo4j_only:
        edges = patch_catalog(args.catalog.resolve(), nodes, edges)
    if not args.duckdb_only:
        patch_neo4j(nodes, edges, args.neo4j_env_file.resolve())
        print("Neo4j overload groups/candidates applied", flush=True)
    print(json.dumps({"candidateEdges": candidates}, ensure_ascii=False))


if __name__ == "__main__":
    main()
