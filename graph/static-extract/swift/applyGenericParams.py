"""Materialize declared generic parameters as graph nodes/edges.

The first Swift extractor already records typeParameterNames on Fn and
TypeDeclaration nodes. This incremental overlay turns those syntax facts into
addressable SwiftGenericParameter nodes without reparsing source.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import tempfile
from pathlib import Path

import duckdb
from neo4j import GraphDatabase

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_ENV = ROOT / "graph" / ".env"
PARAM_PREFIX = "swift-generic-param:"


def load_env(path: Path) -> dict[str, str]:
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def build_data(catalog: Path) -> tuple[list[dict], list[dict], str]:
    con = duckdb.connect(str(catalog), read_only=True)
    rows = con.execute(
        """
        SELECT stable_id, labels,
               json_extract_string(props_json, '$.name') AS name,
               json_extract(props_json, '$.typeParameterNames') AS type_parameters
        FROM canonical_entities
        WHERE (list_contains(labels, 'Fn') OR list_contains(labels, 'TypeDeclaration'))
          AND json_extract(props_json, '$.typeParameterNames') IS NOT NULL
          AND json_array_length(json_extract(props_json, '$.typeParameterNames')) > 0
        """
    ).fetchall()
    provenance_id = con.execute("SELECT id FROM extraction_provenance LIMIT 1").fetchone()[0]
    con.close()
    params = []
    edges = []
    for owner_id, labels, name, raw_parameters in rows:
        try:
            names = json.loads(raw_parameters) if isinstance(raw_parameters, str) else raw_parameters
        except (TypeError, json.JSONDecodeError):
            continue
        if not isinstance(names, list):
            continue
        owner_kind = "Fn" if "Fn" in labels else "TypeDeclaration"
        for index, parameter_name in enumerate(names):
            if not parameter_name:
                continue
            param_id = f"{PARAM_PREFIX}{owner_id}#{index}"
            param = {
                "id": param_id, "name": parameter_name, "index": index,
                "ownerStableId": owner_id, "ownerName": name,
                "ownerKind": owner_kind, "source": "swift-generic-syntax",
            }
            params.append(param)
            edges.append({
                "signature": owner_id + "\x00HAS_GENERIC_PARAMETER\x00" + param_id,
                "from_id": owner_id, "to_id": param_id,
                "rel_type": "HAS_GENERIC_PARAMETER",
                "props_json": json.dumps({
                    "index": index, "name": parameter_name, "source": "swift-generic-syntax",
                }, ensure_ascii=False, separators=(",", ":")),
                "provenance_id": provenance_id,
            })
    return params, edges, provenance_id


def patch_catalog(catalog: Path, params: list[dict], edges: list[dict]) -> None:
    parquet_dir = catalog.parent / "function-flow-parquet"
    nodes_path = parquet_dir / "nodes.parquet"
    rels_path = parquet_dir / "relationships.parquet"
    temp_dir = Path(tempfile.mkdtemp(prefix="swift-generic-patch-"))
    temp_nodes = temp_dir / "nodes.parquet"
    temp_rels = temp_dir / "relationships.parquet"
    con = duckdb.connect(str(temp_dir / "work.duckdb"))
    try:
        con.execute("SET memory_limit='8GB'")
        con.execute("CREATE TABLE nodes AS SELECT * FROM read_parquet(?)", [str(nodes_path)])
        con.execute("CREATE TABLE rels AS SELECT * FROM read_parquet(?)", [str(rels_path)])
        con.execute("DELETE FROM nodes WHERE stable_id LIKE 'swift-generic-param:%'")
        con.execute("DELETE FROM rels WHERE rel_type = 'HAS_GENERIC_PARAMETER'")
        provenance_id = edges[0]["provenance_id"] if edges else None
        con.execute("CREATE TEMP TABLE params (stable_id VARCHAR, labels VARCHAR[], props_json VARCHAR, provenance_id VARCHAR)")
        con.executemany(
            "INSERT INTO params VALUES (?, ?, ?, ?)",
            [(param["id"], ["SwiftGenericParameter", "GenericParameterDeclaration", "CodeEntity"],
              json.dumps(param, ensure_ascii=False, separators=(",", ":")), provenance_id) for param in params],
        )
        con.execute("INSERT INTO nodes SELECT * FROM params")
        con.execute("CREATE TEMP TABLE edges (signature VARCHAR, from_id VARCHAR, to_id VARCHAR, rel_type VARCHAR, props_json VARCHAR, provenance_id VARCHAR)")
        con.executemany(
            "INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?)",
            [(edge["signature"], edge["from_id"], edge["to_id"], edge["rel_type"],
              edge["props_json"], edge["provenance_id"]) for edge in edges],
        )
        con.execute("INSERT INTO rels SELECT * FROM edges")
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
    print(json.dumps({
        "genericParameters": len(params), "edges": len(edges),
        "canonicalNodes": node_count, "canonicalRelationships": rel_count,
    }, ensure_ascii=False), flush=True)


def patch_neo4j(params: list[dict], edges: list[dict], env_file: Path) -> None:
    env = load_env(env_file)
    driver = GraphDatabase.driver(
        env["NEO4J_URI"],
        auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )
    try:
        with driver.session(database="telegram-macos", notifications_min_severity="OFF") as session:
            session.run("CREATE CONSTRAINT swift_generic_param_id IF NOT EXISTS FOR (n:SwiftGenericParameter) REQUIRE n.stableId IS UNIQUE").consume()
            while True:
                removed = session.run("MATCH ()-[r:HAS_GENERIC_PARAMETER]->() WITH r LIMIT 10000 DELETE r RETURN count(*) AS n").single()["n"]
                if removed == 0:
                    break
            session.run("MATCH (n:SwiftGenericParameter) DETACH DELETE n").consume()
            rows = []
            for param in params:
                rows.append({**param, "stableId": param["id"]})
            for start in range(0, len(rows), 5000):
                session.run(
                    "UNWIND $rows AS row CREATE (p:SwiftGenericParameter:GenericParameterDeclaration:CodeEntity) SET p = row",
                    rows=rows[start:start + 5000],
                ).consume()
            for start in range(0, len(edges), 5000):
                batch = edges[start:start + 5000]
                rows = [{
                        "from_id": edge["from_id"], "to_id": edge["to_id"],
                        "index": json.loads(edge["props_json"])["index"],
                        "name": json.loads(edge["props_json"])["name"],
                        "ownerKind": next((p["ownerKind"] for p in params if p["id"] == edge["to_id"]), "Fn"),
                    } for edge in batch]
                for owner_label in ("Fn", "TypeDeclaration"):
                    kind_rows = [row for row in rows if row["ownerKind"] == owner_label]
                    if not kind_rows:
                        continue
                    session.run(
                        f"""UNWIND $rows AS row
                            MATCH (o:`{owner_label}` {{stableId: row.from_id}})
                            MATCH (p:SwiftGenericParameter {{stableId: row.to_id}})
                            CREATE (o)-[:HAS_GENERIC_PARAMETER {{index: row.index, name: row.name, source: 'swift-generic-syntax'}}]->(p)""",
                        rows=kind_rows,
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
    params, edges, _ = build_data(args.catalog.resolve())
    if not args.neo4j_only:
        patch_catalog(args.catalog.resolve(), params, edges)
    if not args.duckdb_only:
        patch_neo4j(params, edges, args.neo4j_env_file.resolve())
        print("Neo4j generic parameter declarations applied", flush=True)


if __name__ == "__main__":
    main()
