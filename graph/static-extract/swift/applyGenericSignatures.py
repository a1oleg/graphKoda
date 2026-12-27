"""Materialize generic signatures and syntactic specialization bindings."""
from __future__ import annotations

import argparse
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
SIGNATURE_PREFIX = "swift-generic-signature:"
REL_TYPES = ["HAS_GENERIC_SIGNATURE", "SIGNATURE_PARAMETER", "SPECIALIZES_SIGNATURE", "GENERIC_ARGUMENT_BINDS_PARAMETER"]


def load_env(path: Path) -> dict[str, str]:
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def build_data(catalog: Path):
    con = duckdb.connect(str(catalog), read_only=True)
    provenance_id = con.execute("SELECT id FROM extraction_provenance LIMIT 1").fetchone()[0]
    param_rows = con.execute(
        """SELECT stable_id,
                  json_extract_string(props_json, '$.ownerStableId'),
                  json_extract_string(props_json, '$.ownerName'),
                  json_extract_string(props_json, '$.ownerKind'),
                  json_extract_string(props_json, '$.name'),
                  CAST(json_extract_string(props_json, '$.index') AS INTEGER)
           FROM canonical_entities WHERE list_contains(labels, 'SwiftGenericParameter')"""
    ).fetchall()
    constrained = {
        row[0] for row in con.execute(
            "SELECT DISTINCT from_id FROM canonical_relationships WHERE rel_type='HAS_GENERIC_CONSTRAINT'"
        ).fetchall()
    }
    type_rows = con.execute(
        """SELECT stable_id, json_extract_string(props_json, '$.name')
           FROM canonical_entities WHERE list_contains(labels, 'TypeDeclaration')"""
    ).fetchall()
    use_rows = con.execute(
        """SELECT stable_id, json_extract_string(props_json, '$.baseType'),
                  json_extract(props_json, '$.typeArguments')
           FROM canonical_entities WHERE list_contains(labels, 'SwiftGenericTypeUse')"""
    ).fetchall()
    con.close()
    by_owner = defaultdict(list)
    for param_id, owner_id, owner_name, owner_kind, name, index in param_rows:
        by_owner[owner_id].append({
            "id": param_id, "ownerId": owner_id, "ownerName": owner_name,
            "ownerKind": owner_kind, "name": name, "index": int(index),
        })
    nodes, edges = [], []
    signatures = {}
    param_by_owner_index = {}
    for owner_id, parameters in by_owner.items():
        parameters.sort(key=lambda item: item["index"])
        owner_name = parameters[0]["ownerName"]
        owner_kind = parameters[0]["ownerKind"]
        signature_id = f"{SIGNATURE_PREFIX}{owner_id}"
        signatures[owner_id] = {
            "id": signature_id, "ownerId": owner_id, "ownerName": owner_name,
            "ownerKind": owner_kind, "arity": len(parameters),
            "parameterNames": [item["name"] for item in parameters],
        }
        nodes.append({
            "id": signature_id, "labels": ["SwiftGenericSignature", "GenericSignature", "CodeEntity"],
            "props": {
                **signatures[owner_id], "constrainedParameterCount":
                    sum(1 for item in parameters if item["id"] in constrained),
                "source": "swift-generics-syntax",
            },
        })
        edges.append({
            "fromId": owner_id, "toId": signature_id, "type": "HAS_GENERIC_SIGNATURE",
            "fromLabel": owner_kind, "toLabel": "SwiftGenericSignature",
            "props": {"arity": len(parameters), "source": "swift-generics-syntax"},
        })
        for position, parameter in enumerate(parameters):
            param_by_owner_index[(owner_id, position)] = parameter
            edges.append({
                "fromId": signature_id, "toId": parameter["id"], "type": "SIGNATURE_PARAMETER",
                "fromLabel": "SwiftGenericSignature", "toLabel": "SwiftGenericParameter",
                "props": {"index": position, "name": parameter["name"], "source": "swift-generics-syntax"},
            })
    # Only unambiguous type-name -> TypeDeclaration mappings are used.
    type_ids = defaultdict(list)
    for type_id, name in type_rows:
        if name and type_id not in type_ids[name]:
            type_ids[name].append(type_id)
    unique_types = {name: ids[0] for name, ids in type_ids.items() if len(ids) == 1}
    specializations = 0
    bindings = 0
    for use_id, base_type, args_json in use_rows:
        try:
            arguments = json.loads(args_json) if isinstance(args_json, str) else (args_json or [])
        except (TypeError, json.JSONDecodeError):
            args_json = "[]"
            arguments = []
        base_id = unique_types.get(base_type)
        if not base_id or base_id not in signatures:
            continue
        signature = signatures[base_id]
        arity_match = len(arguments) == signature["arity"]
        edges.append({
            "fromId": use_id, "toId": signature["id"], "type": "SPECIALIZES_SIGNATURE",
            "fromLabel": "SwiftGenericTypeUse", "toLabel": "SwiftGenericSignature",
            "props": {
                "argumentCount": len(arguments), "expectedArity": signature["arity"],
                "arityMatch": arity_match, "resolution": "syntactic-arity-only",
                "source": "swift-generics-syntax",
            },
        })
        specializations += 1
        for position, argument in enumerate(arguments):
            parameter = param_by_owner_index.get((base_id, position))
            if not parameter:
                continue
            edges.append({
                "fromId": use_id, "toId": parameter["id"], "type": "GENERIC_ARGUMENT_BINDS_PARAMETER",
                "fromLabel": "SwiftGenericTypeUse", "toLabel": "SwiftGenericParameter",
                "props": {
                    "index": position, "parameterName": parameter["name"],
                    "argumentText": argument, "resolution": "syntactic-position",
                    "source": "swift-generics-syntax",
                },
            })
            bindings += 1
    return nodes, edges, provenance_id, specializations, bindings


def patch_catalog(catalog: Path, nodes: list[dict], edges: list[dict]):
    parquet_dir = catalog.parent / "function-flow-parquet"
    nodes_path = parquet_dir / "nodes.parquet"
    rels_path = parquet_dir / "relationships.parquet"
    temp_dir = Path(tempfile.mkdtemp(prefix="swift-generic-signatures-"))
    temp_nodes = temp_dir / "nodes.parquet"
    temp_rels = temp_dir / "rels.parquet"
    con = duckdb.connect(str(temp_dir / "work.duckdb"))
    try:
        con.execute("SET memory_limit='8GB'")
        con.execute("CREATE TABLE nodes AS SELECT * FROM read_parquet(?)", [str(nodes_path)])
        con.execute("CREATE TABLE rels AS SELECT * FROM read_parquet(?)", [str(rels_path)])
        con.execute("DELETE FROM nodes WHERE stable_id LIKE 'swift-generic-signature:%'")
        con.execute("DELETE FROM rels WHERE rel_type IN ('HAS_GENERIC_SIGNATURE','SIGNATURE_PARAMETER','SPECIALIZES_SIGNATURE','GENERIC_ARGUMENT_BINDS_PARAMETER')")
        provenance_id = con.execute("SELECT id FROM read_parquet(?) LIMIT 1", [str(parquet_dir / "provenance.parquet")]).fetchone()[0]
        con.execute("CREATE TEMP TABLE new_nodes (stable_id VARCHAR, labels VARCHAR[], props_json VARCHAR, provenance_id VARCHAR)")
        con.executemany(
            "INSERT INTO new_nodes VALUES (?, ?, ?, ?)",
            [(node["id"], node["labels"], json.dumps(node["props"], ensure_ascii=False, separators=(",", ":")), provenance_id) for node in nodes],
        )
        con.execute("INSERT INTO nodes SELECT * FROM new_nodes")
        con.execute("CREATE TEMP TABLE raw_edges (from_id VARCHAR, to_id VARCHAR, rel_type VARCHAR, props_json VARCHAR, from_label VARCHAR, to_label VARCHAR)")
        con.executemany(
            "INSERT INTO raw_edges VALUES (?, ?, ?, ?, ?, ?)",
            [(edge["fromId"], edge["toId"], edge["type"], json.dumps(edge["props"], ensure_ascii=False, separators=(",", ":")), edge["fromLabel"], edge["toLabel"]) for edge in edges],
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
    print(json.dumps({
        "signatures": len(nodes), "edges": len(valid_edges),
        "canonicalNodes": node_count, "canonicalRelationships": rel_count,
    }, ensure_ascii=False), flush=True)
    return valid_edges


def patch_neo4j(nodes: list[dict], edges: list[dict], env_file: Path) -> None:
    env = load_env(env_file)
    driver = GraphDatabase.driver(
        env["NEO4J_URI"],
        auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )
    try:
        with driver.session(database="telegram-macos", notifications_min_severity="OFF") as session:
            session.run("CREATE CONSTRAINT swift_generic_signature_id IF NOT EXISTS FOR (n:SwiftGenericSignature) REQUIRE n.stableId IS UNIQUE").consume()
            for rel_type in REL_TYPES:
                while True:
                    removed = session.run(f"MATCH ()-[r:`{rel_type}`]->() WITH r LIMIT 10000 DELETE r RETURN count(*) AS n").single()["n"]
                    if removed == 0:
                        break
            session.run("MATCH (n:SwiftGenericSignature) DETACH DELETE n").consume()
            for start in range(0, len(nodes), 5000):
                rows = [{**node["props"], "stableId": node["id"]} for node in nodes[start:start + 5000]]
                session.run("UNWIND $rows AS row CREATE (n:SwiftGenericSignature:GenericSignature:CodeEntity) SET n = row", rows=rows).consume()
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
    nodes, edges, _, _, _ = build_data(args.catalog.resolve())
    if not args.neo4j_only:
        edges = patch_catalog(args.catalog.resolve(), nodes, edges)
    else:
        # Derive valid edges from the current catalog without rewriting files.
        con = duckdb.connect(str(args.catalog.resolve()), read_only=True)
        existing = {row[0] for row in con.execute("SELECT stable_id FROM canonical_entities").fetchall()}
        existing.update(node["id"] for node in nodes)
        con.close()
        allowed = set()
        for edge in edges:
            if edge["fromId"] in existing and edge["toId"] in existing:
                allowed.add((edge["fromId"], edge["toId"], edge["type"]))
        seen = set()
        edges = [edge for edge in edges if (edge["fromId"], edge["toId"], edge["type"]) in allowed and not ((edge["fromId"], edge["toId"], edge["type"]) in seen or seen.add((edge["fromId"], edge["toId"], edge["type"])))]
    if not args.duckdb_only:
        patch_neo4j(nodes, edges, args.neo4j_env_file.resolve())
        print("Neo4j generic signatures/specializations applied", flush=True)


if __name__ == "__main__":
    main()
