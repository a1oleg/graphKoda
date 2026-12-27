"""Apply syntactic generic constraints/type-argument-use nodes and edges."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import tempfile
import time
from collections import defaultdict
from pathlib import Path

import duckdb
from neo4j import GraphDatabase

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_NODES = ROOT.parent / "graphKoda-data" / "telegram-macos" / "logs" / "swift-generics-nodes.jsonl"
DEFAULT_EDGES = ROOT.parent / "graphKoda-data" / "telegram-macos" / "logs" / "swift-generics-edges.jsonl"
DEFAULT_ENV = ROOT / "graph" / ".env"
REL_TYPES = ["HAS_TYPE_USE", "USES_TYPE", "TYPE_ARGUMENT", "HAS_GENERIC_CONSTRAINT", "CONSTRAINS_TO_TYPE"]
NODE_PREFIXES = ["swift-generic-use:%", "swift-generic-constraint:%"]


def load_env(path: Path) -> dict[str, str]:
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def read_jsonl(path: Path) -> list[dict]:
    rows = []
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            if line.strip():
                rows.append(json.loads(line))
    return rows


def valid_edges_from_catalog(catalog: Path, edges: list[dict]) -> list[dict]:
    con = duckdb.connect(str(catalog), read_only=True)
    try:
        con.execute("CREATE TEMP TABLE raw_edges (from_id VARCHAR, to_id VARCHAR, rel_type VARCHAR)")
        con.executemany(
            "INSERT INTO raw_edges VALUES (?, ?, ?)",
            [(edge["fromId"], edge["toId"], edge["type"]) for edge in edges],
        )
        allowed = set(con.execute(
            """SELECT DISTINCT r.from_id, r.to_id, r.rel_type
               FROM raw_edges r
               JOIN canonical_entities a ON a.stable_id = r.from_id
               JOIN canonical_entities b ON b.stable_id = r.to_id"""
        ).fetchall())
    finally:
        con.close()
    seen = set()
    valid = []
    for edge in edges:
        key = (edge["fromId"], edge["toId"], edge["type"])
        if key in allowed and key not in seen:
            seen.add(key)
            valid.append(edge)
    return valid


def patch_catalog(catalog: Path, nodes: list[dict], edges: list[dict]) -> tuple[int, int, list[dict]]:
    parquet_dir = catalog.parent / "function-flow-parquet"
    nodes_path = parquet_dir / "nodes.parquet"
    rels_path = parquet_dir / "relationships.parquet"
    temp_dir = Path(tempfile.mkdtemp(prefix="swift-generics-patch-"))
    temp_nodes = temp_dir / "nodes.parquet"
    temp_rels = temp_dir / "rels.parquet"
    con = duckdb.connect(str(temp_dir / "work.duckdb"))
    try:
        con.execute("SET memory_limit='8GB'")
        con.execute("CREATE TABLE nodes AS SELECT * FROM read_parquet(?)", [str(nodes_path)])
        con.execute("CREATE TABLE rels AS SELECT * FROM read_parquet(?)", [str(rels_path)])
        con.execute("DELETE FROM nodes WHERE stable_id LIKE 'swift-generic-use:%' OR stable_id LIKE 'swift-generic-constraint:%'")
        con.execute("DELETE FROM rels WHERE rel_type IN ('HAS_TYPE_USE','USES_TYPE','TYPE_ARGUMENT','HAS_GENERIC_CONSTRAINT','CONSTRAINS_TO_TYPE')")
        con.execute("CREATE TEMP TABLE provenance AS SELECT id FROM read_parquet(?) LIMIT 1", [str(parquet_dir / "provenance.parquet")])
        provenance_id = con.execute("SELECT id FROM provenance").fetchone()[0]
        con.execute("CREATE TEMP TABLE new_nodes (stable_id VARCHAR, labels VARCHAR[], props_json VARCHAR, provenance_id VARCHAR)")
        con.executemany(
            "INSERT INTO new_nodes VALUES (?, ?, ?, ?)",
            [(node["id"], node["labels"], json.dumps(node["props"], ensure_ascii=False, separators=(",", ":")), provenance_id) for node in nodes],
        )
        con.execute("INSERT INTO nodes SELECT * FROM new_nodes")
        # Rows are inserted from Python because props are heterogeneous JSON maps.
        con.execute("CREATE TEMP TABLE raw_edges (from_id VARCHAR, to_id VARCHAR, rel_type VARCHAR, props_json VARCHAR, from_label VARCHAR, to_label VARCHAR)")
        con.executemany(
            "INSERT INTO raw_edges VALUES (?, ?, ?, ?, ?, ?)",
            [(edge["fromId"], edge["toId"], edge["type"], json.dumps(edge["props"], ensure_ascii=False, separators=(",", ":")), edge["fromLabel"], edge["toLabel"]) for edge in edges],
        )
        con.execute("""CREATE TEMP TABLE valid_edges AS
                       SELECT * FROM (
                         SELECT DISTINCT ON (r.from_id, r.rel_type, r.to_id)
                           r.from_id, r.to_id, r.rel_type, r.props_json, r.from_label, r.to_label
                         FROM raw_edges r
                         JOIN nodes a ON a.stable_id = r.from_id
                         JOIN nodes b ON b.stable_id = r.to_id
                         ORDER BY r.from_id, r.rel_type, r.to_id
                       )""")
        raw_distinct = con.execute("SELECT count(*) FROM (SELECT DISTINCT from_id, rel_type, to_id FROM raw_edges)").fetchone()[0]
        dropped = raw_distinct - con.execute("SELECT count(*) FROM valid_edges").fetchone()[0]
        valid_keys = con.execute("SELECT from_id, to_id, rel_type FROM valid_edges").fetchall()
        con.execute("""INSERT INTO rels
                       SELECT from_id || chr(0) || rel_type || chr(0) || to_id AS signature,
                              from_id, to_id, rel_type, props_json, ? AS provenance_id
                       FROM valid_edges""", [provenance_id])
        node_count = con.execute("SELECT count(*) FROM nodes").fetchone()[0]
        rel_count = con.execute("SELECT count(*) FROM rels").fetchone()[0]
        inserted_edges = con.execute("SELECT count(*) FROM valid_edges").fetchone()[0]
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
        "nodes": len(nodes), "rawEdges": len(edges), "validEdges": inserted_edges,
        "droppedOrDuplicateEdges": dropped, "canonicalNodes": node_count,
        "canonicalRelationships": rel_count,
    }, ensure_ascii=False), flush=True)
    allowed = set(valid_keys)
    seen = set()
    valid_edges = []
    for edge in edges:
        key = (edge["fromId"], edge["toId"], edge["type"])
        if key in allowed and key not in seen:
            seen.add(key)
            valid_edges.append(edge)
    return node_count, rel_count, valid_edges


def patch_neo4j(nodes: list[dict], edges: list[dict], env_file: Path) -> None:
    env = load_env(env_file)
    driver = GraphDatabase.driver(
        env["NEO4J_URI"],
        auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )
    try:
        with driver.session(database="telegram-macos", notifications_min_severity="OFF") as session:
            session.run("CREATE CONSTRAINT swift_generic_type_use_id IF NOT EXISTS FOR (n:SwiftGenericTypeUse) REQUIRE n.stableId IS UNIQUE").consume()
            session.run("CREATE CONSTRAINT swift_generic_constraint_id IF NOT EXISTS FOR (n:SwiftGenericConstraint) REQUIRE n.stableId IS UNIQUE").consume()
            index_names = []
            for label in ("TypeDeclaration", "TypeAliasDeclaration", "ExtensionDeclaration"):
                index_name = f"swift_generics_{label.lower()}_stable_id"
                index_names.append(index_name)
                session.run(f"CREATE INDEX {index_name} IF NOT EXISTS FOR (n:`{label}`) ON (n.stableId)").consume()
            deadline = time.time() + 300
            while time.time() < deadline:
                rows = session.run(
                    "SHOW INDEXES YIELD name, state WHERE name IN $names RETURN collect({name:name, state:state}) AS rows",
                    names=index_names,
                ).single()["rows"]
                if all(row["state"] == "ONLINE" for row in rows) and len(rows) == len(index_names):
                    break
                time.sleep(1)
            else:
                raise TimeoutError("Swift generics indexes did not become ONLINE")
            for rel_type in REL_TYPES:
                while True:
                    removed = session.run(
                        f"MATCH ()-[r:`{rel_type}`]->() WITH r LIMIT 10000 DELETE r RETURN count(*) AS n"
                    ).single()["n"]
                    if removed == 0:
                        break
            for label in ("SwiftGenericTypeUse", "SwiftGenericConstraint"):
                session.run(f"MATCH (n:{label}) DETACH DELETE n").consume()
            use_nodes = [node for node in nodes if "SwiftGenericTypeUse" in node["labels"]]
            constraint_nodes = [node for node in nodes if "SwiftGenericConstraint" in node["labels"]]
            for label, items, extra in (
                ("SwiftGenericTypeUse", use_nodes, "TypeUse:CodeEntity"),
                ("SwiftGenericConstraint", constraint_nodes, "GenericConstraint:CodeEntity"),
            ):
                for start in range(0, len(items), 5000):
                    rows = [{**item["props"], "stableId": item["id"]} for item in items[start:start + 5000]]
                    session.run(
                        f"UNWIND $rows AS row CREATE (n:{label}:{extra}) SET n = row",
                        rows=rows,
                    ).consume()
            groups = defaultdict(list)
            for edge in edges:
                groups[(edge["type"], edge["fromLabel"], edge["toLabel"])].append(edge)
            for (edge_type, from_label, to_label), group in groups.items():
                for start in range(0, len(group), 5000):
                    batch = group[start:start + 5000]
                    rows = [{"fromId": edge["fromId"], "toId": edge["toId"], "props": edge["props"]} for edge in batch]
                    session.run(
                        f"""UNWIND $rows AS row
                            MATCH (a:`{from_label}` {{stableId: row.fromId}})
                            MATCH (b:`{to_label}` {{stableId: row.toId}})
                            CREATE (a)-[r:`{edge_type}`]->(b)
                            SET r += row.props""",
                        rows=rows,
                    ).consume()
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=DEFAULT_CATALOG)
    parser.add_argument("--nodes", type=Path, default=DEFAULT_NODES)
    parser.add_argument("--edges", type=Path, default=DEFAULT_EDGES)
    parser.add_argument("--neo4j-env-file", type=Path, default=DEFAULT_ENV)
    parser.add_argument("--duckdb-only", action="store_true")
    parser.add_argument("--neo4j-only", action="store_true")
    args = parser.parse_args()
    nodes = read_jsonl(args.nodes)
    edges = read_jsonl(args.edges)
    if not args.neo4j_only:
        _, _, edges = patch_catalog(args.catalog.resolve(), nodes, edges)
    else:
        edges = valid_edges_from_catalog(args.catalog.resolve(), edges)
    if not args.duckdb_only:
        patch_neo4j(nodes, edges, args.neo4j_env_file.resolve())
        print("Neo4j generic constraints/type-uses applied", flush=True)


if __name__ == "__main__":
    main()
