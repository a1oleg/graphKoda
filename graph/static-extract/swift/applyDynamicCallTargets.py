"""Resolve locally observable indirect-call targets into a unified edge type.

This is flow-based within the syntax graph: direct callback calls, callback
parameters, values stored in callback properties/containers and their aliases.
It does not pretend to resolve ObjC/untyped dynamic dispatch.
"""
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
REL_TYPE = "DYNAMIC_CALL_TARGET"


def load_env(path: Path) -> dict[str, str]:
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def build_edges(catalog: Path) -> tuple[list[dict], dict]:
    con = duckdb.connect(str(catalog), read_only=True)
    con.execute(
        """CREATE TEMP TABLE dyn AS
           WITH direct AS (
             SELECT from_id AS call_id, to_id AS target_id, 'direct-closure' AS via
             FROM canonical_relationships WHERE rel_type = 'INVOKES_CLOSURE'
             UNION ALL
             SELECT from_id, to_id, 'direct-callback-parameter'
             FROM canonical_relationships WHERE rel_type = 'INVOKES_CALLBACK_PARAMETER'
             UNION ALL
             SELECT c.from_id, s.from_id, 'callback-property'
             FROM canonical_relationships c
             JOIN canonical_relationships s
               ON s.to_id = c.to_id AND s.rel_type = 'CALLBACK_STORED_IN_PROPERTY'
             WHERE c.rel_type = 'INVOKES_CALLBACK_PROPERTY'
             UNION ALL
             SELECT c.from_id, s.from_id, 'callback-container'
             FROM canonical_relationships c
             JOIN canonical_relationships s
               ON s.to_id = c.to_id AND s.rel_type = 'CALLBACK_STORED_IN_CONTAINER'
             WHERE c.rel_type = 'INVOKES_CALLBACK_IN_CONTAINER'
           )
           SELECT DISTINCT call_id, target_id, via FROM direct
           WHERE call_id <> target_id"""
    )
    rows = con.execute(
        """SELECT d.call_id, d.target_id, d.via, e.labels
           FROM dyn d JOIN canonical_entities e ON e.stable_id = d.target_id"""
    ).fetchall()
    provenance_id = con.execute("SELECT id FROM extraction_provenance LIMIT 1").fetchone()[0]
    con.close()
    edges = []
    counts = defaultdict(int)
    for call_id, target_id, via, labels in rows:
        if "CallbackFn" in labels:
            target_label = "CallbackFn"
        elif "Parameter" in labels:
            target_label = "Parameter"
        elif "PropertyDeclaration" in labels:
            target_label = "PropertyDeclaration"
        else:
            # LocalBinding is a container/property alias in some flows; it is
            # not a concrete callable target by itself.
            continue
        edges.append({
            "from_id": call_id, "to_id": target_id, "target_label": target_label,
            "props": {"via": via, "resolution": "local-flow", "source": "swift-dynamic-call-targets"},
        })
        counts[via] += 1
    return edges, {"provenance_id": provenance_id, "viaCounts": dict(counts)}


def patch_catalog(catalog: Path, edges: list[dict], provenance_id: str) -> tuple[int, int]:
    parquet_dir = catalog.parent / "function-flow-parquet"
    nodes_path = parquet_dir / "nodes.parquet"
    rels_path = parquet_dir / "relationships.parquet"
    temp_dir = Path(tempfile.mkdtemp(prefix="swift-dynamic-call-"))
    temp_rels = temp_dir / "rels.parquet"
    con = duckdb.connect(str(temp_dir / "work.duckdb"))
    try:
        con.execute("SET memory_limit='8GB'")
        con.execute("CREATE TABLE rels AS SELECT * FROM read_parquet(?)", [str(rels_path)])
        con.execute("DELETE FROM rels WHERE rel_type = 'DYNAMIC_CALL_TARGET'")
        con.execute("CREATE TEMP TABLE edges (from_id VARCHAR, to_id VARCHAR, rel_type VARCHAR, props_json VARCHAR, provenance_id VARCHAR)")
        con.executemany(
            "INSERT INTO edges VALUES (?, ?, ?, ?, ?)",
            [(edge["from_id"], edge["to_id"], REL_TYPE,
              json.dumps(edge["props"], ensure_ascii=False, separators=(",", ":")), provenance_id) for edge in edges],
        )
        con.execute("""INSERT INTO rels
                       SELECT from_id || chr(0) || rel_type || chr(0) || to_id, from_id, to_id, rel_type, props_json, provenance_id
                       FROM edges""")
        node_count = con.execute("SELECT count(*) FROM read_parquet(?)", [str(nodes_path)]).fetchone()[0]
        rel_count = con.execute("SELECT count(*) FROM rels").fetchone()[0]
        con.execute(f"COPY rels TO '{str(temp_rels).replace(chr(39), chr(39)*2)}' (FORMAT PARQUET)")
    finally:
        con.close()
    os.replace(temp_rels, rels_path)
    cat = duckdb.connect(str(catalog))
    try:
        cat.execute("UPDATE staging_stats SET value = ? WHERE name = 'canonicalRelationships'", [rel_count])
    finally:
        cat.close()
    shutil.rmtree(temp_dir, ignore_errors=True)
    print(json.dumps({"dynamicCallTargets": len(edges), "canonicalNodes": node_count, "canonicalRelationships": rel_count}, ensure_ascii=False), flush=True)
    return node_count, rel_count


def patch_neo4j(edges: list[dict], env_file: Path) -> None:
    env = load_env(env_file)
    driver = GraphDatabase.driver(
        env["NEO4J_URI"],
        auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )
    try:
        with driver.session(database="telegram-macos", notifications_min_severity="OFF") as session:
            while True:
                removed = session.run("MATCH ()-[r:DYNAMIC_CALL_TARGET]->() WITH r LIMIT 10000 DELETE r RETURN count(*) AS n").single()["n"]
                if removed == 0:
                    break
            groups = defaultdict(list)
            for edge in edges:
                groups[edge["target_label"]].append(edge)
            for target_label, group in groups.items():
                for start in range(0, len(group), 5000):
                    batch = group[start:start + 5000]
                    rows = [{"callId": edge["from_id"], "targetId": edge["to_id"], "props": edge["props"]} for edge in batch]
                    session.run(
                        f"""UNWIND $rows AS row
                            MATCH (c:Call {{stableId: row.callId}})
                            MATCH (t:`{target_label}` {{stableId: row.targetId}})
                            CREATE (c)-[r:DYNAMIC_CALL_TARGET]->(t) SET r += row.props""",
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
    edges, data = build_edges(args.catalog.resolve())
    if not args.neo4j_only:
        patch_catalog(args.catalog.resolve(), edges, data["provenance_id"])
    if not args.duckdb_only:
        patch_neo4j(edges, args.neo4j_env_file.resolve())
        print("Neo4j dynamic call targets applied", flush=True)
    print(json.dumps({"viaCounts": data["viaCounts"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
