"""Apply the incremental Swift CFG/dataflow overlay to DuckDB and Neo4j.

This does not rebuild the main Swift catalog: it removes the old lexical
heuristics (LEXICAL_NEXT and name-based SystemPrimitive properties), then inserts
the CFG edges generated from tree-sitter AST structural analysis.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import duckdb
from neo4j import GraphDatabase


ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_OVERLAY = ROOT.parent / "graphKoda-data" / "telegram-macos" / "logs" / "swift-cfg-overlay.jsonl"
DEFAULT_ENV = ROOT / "graph" / ".env"
REMOVED_PROPS = [
    "systemPrimitive", "primitiveFamily", "primitiveEvidence",
    "primitiveName", "receiverRoot",
]
CFG_TYPES = [
    "NEXT", "TRUE", "FALSE", "OPTION_CASE", "OPTION_DEFAULT",
    "ARGUMENT_CALL", "RETURN_CALL", "ASSIGNMENT_CALL",
]
KIND_CASE = """
CASE
  WHEN list_contains(labels, 'CallbackFn') THEN 'CallbackFn'
  WHEN list_contains(labels, 'BranchArm') THEN 'BranchArm'
  WHEN list_contains(labels, 'Branch') THEN 'Branch'
  WHEN list_contains(labels, 'Loop') THEN 'Loop'
  WHEN list_contains(labels, 'Return') THEN 'Return'
  WHEN list_contains(labels, 'Throw') THEN 'Throw'
  WHEN list_contains(labels, 'Assignment') THEN 'Assignment'
  WHEN list_contains(labels, 'Call') THEN 'Call'
  WHEN list_contains(labels, 'Parameter') THEN 'Parameter'
  WHEN list_contains(labels, 'LocalBinding') THEN 'LocalBinding'
  WHEN list_contains(labels, 'PropertyDeclaration') THEN 'Property'
  WHEN list_contains(labels, 'Fn') THEN 'Fn'
  ELSE NULL
END
"""
NEO4J_LABELS = {
    "CallbackFn": "CallbackFn", "BranchArm": "BranchArm", "Branch": "Branch",
    "Loop": "Loop", "Return": "Return", "Throw": "Throw",
    "Assignment": "Assignment", "Call": "Call", "Fn": "Fn",
    "Parameter": "Parameter", "LocalBinding": "LocalBinding",
    "Property": "PropertyDeclaration",
}


def load_env(path: Path) -> dict[str, str]:
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def patch_catalog(catalog: Path, overlay: Path) -> dict:
    import os
    import shutil
    import tempfile

    parquet_dir = catalog.parent / "function-flow-parquet"
    nodes_path = parquet_dir / "nodes.parquet"
    rels_path = parquet_dir / "relationships.parquet"
    temp_dir = Path(tempfile.mkdtemp(prefix="swift-cfg-patch-"))
    temp_db = temp_dir / "work.duckdb"
    temp_nodes = temp_dir / "nodes.parquet"
    temp_rels = temp_dir / "relationships.parquet"
    con = duckdb.connect(str(temp_db))
    try:
        con.execute("SET memory_limit='8GB'")
        con.execute("CREATE TABLE nodes AS SELECT * FROM read_parquet(?)", [str(nodes_path)])
        con.execute("CREATE TABLE rels AS SELECT * FROM read_parquet(?)", [str(rels_path)])
        con.execute(
            """CREATE TEMP TABLE overlay_raw AS
               SELECT * FROM read_json(?, format='newline_delimited', columns={
                 'fromId':'VARCHAR','toId':'VARCHAR','type':'VARCHAR','props':'JSON'
               })""",
            [str(overlay)],
        )
        con.execute(
            f"""
            CREATE TEMP TABLE overlay AS
            SELECT o."fromId" AS fromId, o."toId" AS toId, o.type AS type,
                   o.props AS props, {KIND_CASE.replace('labels', 'a.labels')} AS fromKind,
                   {KIND_CASE.replace('labels', 'b.labels')} AS toKind
            FROM overlay_raw o
            JOIN nodes a ON a.stable_id = o."fromId"
            JOIN nodes b ON b.stable_id = o."toId"
            """
        )
        overlay_count = con.execute("SELECT count(*) FROM overlay").fetchone()[0]
        unknown = con.execute("SELECT count(*) FROM overlay WHERE fromKind IS NULL OR toKind IS NULL").fetchone()[0]
        if unknown:
            print(f"dropping {unknown} overlay edges with unknown endpoint kinds", flush=True)
            con.execute("CREATE TEMP TABLE overlay_filtered AS SELECT * FROM overlay WHERE fromKind IS NOT NULL AND toKind IS NOT NULL")
            con.execute("DROP TABLE overlay")
            con.execute("ALTER TABLE overlay_filtered RENAME TO overlay")
            overlay_count = con.execute("SELECT count(*) FROM overlay").fetchone()[0]
        stats = dict(con.execute("SELECT type, count(*) FROM overlay GROUP BY type ORDER BY type").fetchall())
        print("overlay edges", overlay_count, "by type", stats, flush=True)

        overlay_types = sorted(stats)
        type_literals = ", ".join("'" + item + "'" for item in overlay_types)
        con.execute(f"DELETE FROM rels WHERE rel_type = 'LEXICAL_NEXT' OR rel_type IN ({type_literals})")
        removed_keys = ", ".join("'" + key + "'" for key in REMOVED_PROPS)
        con.execute(f"""
            UPDATE nodes
            SET labels = list_filter(labels, x -> x NOT IN ('System', 'SystemPrimitive')),
                props_json = to_json(map_from_entries(list_transform(
                    list_filter(json_keys(CAST(props_json AS JSON)), k -> k NOT IN ({removed_keys})),
                    k -> struct_pack(key := k, value := json_extract(CAST(props_json AS JSON), '$.' || k))
                )))
            WHERE list_contains(labels, 'Call')
        """)
        cleaned = con.execute("SELECT count(*) FROM nodes WHERE list_contains(labels, 'Call')").fetchone()[0]
        print("cleaned Call nodes", cleaned, flush=True)

        # extraction_provenance lives in the catalog DuckDB, not in Parquet.
        cat = duckdb.connect(str(catalog), read_only=True)
        try:
            provenance_id = cat.execute("SELECT id FROM extraction_provenance LIMIT 1").fetchone()[0]
        finally:
            cat.close()
        con.execute(
            """
            INSERT INTO rels
              (signature, from_id, to_id, rel_type, props_json, provenance_id)
            SELECT fromId || chr(0) || type || chr(0) || toId, fromId, toId, type,
                   props::VARCHAR, ?
            FROM overlay
            """, [provenance_id],
        )
        total = con.execute("SELECT count(*) FROM rels").fetchone()[0]
        print("catalog canonicalRelationships", total, flush=True)
        con.execute(f"COPY nodes TO '{str(temp_nodes).replace(chr(39), chr(39)*2)}' (FORMAT PARQUET)")
        con.execute(f"COPY rels TO '{str(temp_rels).replace(chr(39), chr(39)*2)}' (FORMAT PARQUET)")
    finally:
        con.close()

    nodes_backup = parquet_dir / "nodes.parquet.pre_cfg"
    rels_backup = parquet_dir / "relationships.parquet.pre_cfg"
    # Keep a backup on first run; the views stay pointed at the live filenames.
    if not nodes_backup.exists():
        shutil.copy2(nodes_path, nodes_backup)
    if not rels_backup.exists():
        shutil.copy2(rels_path, rels_backup)
    os.replace(temp_nodes, nodes_path)
    os.replace(temp_rels, rels_path)
    cat = duckdb.connect(str(catalog))
    try:
        cat.execute("UPDATE staging_stats SET value = ? WHERE name = 'canonicalRelationships'", [total])
    finally:
        cat.close()
    shutil.rmtree(temp_dir, ignore_errors=True)
    print("parquet files replaced; backups: nodes.parquet.pre_cfg, relationships.parquet.pre_cfg", flush=True)
    return {"overlay": overlay_count, "canonicalRelationships": total, "byType": stats}


def patch_neo4j(con, env_file: Path) -> None:
    env = load_env(env_file)
    driver = GraphDatabase.driver(
        env["NEO4J_URI"],
        auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )
    try:
        overlay_types = [row[0] for row in con.execute("SELECT DISTINCT type FROM overlay_keep ORDER BY type").fetchall()]
        with driver.session(database="telegram-macos", notifications_min_severity="OFF") as session:
            index_names = []
            for kind, label in NEO4J_LABELS.items():
                if kind in ("Call", "Fn"):
                    continue
                name = f"swift_cfg_{kind.lower()}_stable_id"
                index_names.append(name)
                session.run(
                    f"CREATE INDEX {name} IF NOT EXISTS FOR (n:`{label}`) ON (n.stableId)"
                ).consume()
            # Wait for indexes before bulk endpoint lookup.
            import time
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
                raise TimeoutError("CFG overlay indexes did not become ONLINE")
            print("indexes online", len(index_names), flush=True)

            for rel_type in ["LEXICAL_NEXT", *overlay_types]:
                while True:
                    removed = session.run(
                        f"MATCH ()-[r:`{rel_type}`]->() WITH r LIMIT 10000 DELETE r RETURN count(*) AS n"
                    ).single()["n"]
                    if removed == 0:
                        break
            for label in ("System", "SystemPrimitive"):
                while True:
                    removed = session.run(
                        f"MATCH (n:`{label}`) WITH n LIMIT 10000 REMOVE n:`{label}` RETURN count(*) AS n"
                    ).single()["n"]
                    if removed == 0:
                        break
            while True:
                removed = session.run(
                    """
                    MATCH (n:Call) WHERE n.systemPrimitive IS NOT NULL OR n.primitiveFamily IS NOT NULL
                       OR n.primitiveEvidence IS NOT NULL OR n.primitiveName IS NOT NULL OR n.receiverRoot IS NOT NULL
                    WITH n LIMIT 10000
                    REMOVE n.systemPrimitive, n.primitiveFamily, n.primitiveEvidence,
                           n.primitiveName, n.receiverRoot
                    RETURN count(*) AS n
                    """
                ).single()["n"]
                if removed == 0:
                    break
            print("lexical heuristic labels/properties removed", flush=True)

            cursor = con.execute(
                "SELECT fromId, toId, type, fromKind, toKind, to_json(props)::VARCHAR FROM overlay_keep"
            )
            written = 0
            skipped_unknown = 0
            while True:
                batch = cursor.fetchmany(5000)
                if not batch:
                    break
                groups: dict[tuple[str, str, str], list[dict]] = {}
                for row in batch:
                    from_id, to_id, edge_type, from_kind, to_kind, props_json = row
                    if from_kind not in NEO4J_LABELS or to_kind not in NEO4J_LABELS:
                        skipped_unknown += 1
                        continue
                    props = json.loads(props_json or "{}")
                    properties = {key: value for key, value in props.items() if value is not None}
                    properties["language"] = "swift"
                    groups.setdefault((from_kind, to_kind, edge_type), []).append({
                        "fromId": from_id, "toId": to_id,
                        "properties": properties,
                    })
                for (from_kind, to_kind, edge_type), rows in groups.items():
                    query = f"""
                    UNWIND $rows AS row
                    MATCH (a:`{NEO4J_LABELS[from_kind]}` {{stableId: row.fromId}})
                    MATCH (b:`{NEO4J_LABELS[to_kind]}` {{stableId: row.toId}})
                    CREATE (a)-[r:`{edge_type}`]->(b)
                    SET r += row.properties
                    """
                    result = session.run(query, rows=rows)
                    result.consume()
                written += len(batch)
                if written % 100000 == 0:
                    print("neo4j overlay edges written", written, flush=True)
            print("neo4j overlay edges total", written, flush=True)
            if skipped_unknown:
                print("neo4j skipped unknown-kind edges", skipped_unknown, flush=True)
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=DEFAULT_CATALOG)
    parser.add_argument("--overlay", type=Path, default=DEFAULT_OVERLAY)
    parser.add_argument("--neo4j-env-file", type=Path, default=DEFAULT_ENV)
    parser.add_argument("--duckdb-only", action="store_true")
    parser.add_argument("--neo4j-only", action="store_true")
    args = parser.parse_args()
    if not args.neo4j_only:
        patch_catalog(args.catalog.resolve(), args.overlay.resolve())
        con = duckdb.connect(str(args.catalog.resolve()))
        con.execute(
            f"""
            CREATE TEMP TABLE overlay_keep AS
            SELECT o."fromId" AS fromId, o."toId" AS toId, o.type AS type,
                   o.props AS props, {KIND_CASE.replace('labels', 'a.labels')} AS fromKind,
                   {KIND_CASE.replace('labels', 'b.labels')} AS toKind
            FROM read_json(?, format='newline_delimited', columns={{
              'fromId':'VARCHAR','toId':'VARCHAR','type':'VARCHAR','props':'JSON'
            }}) o
            JOIN canonical_entities a ON a.stable_id = o."fromId"
            JOIN canonical_entities b ON b.stable_id = o."toId"
            """, [str(args.overlay.resolve())],
        )
    else:
        con = duckdb.connect(str(args.catalog.resolve()), read_only=True)
        con.execute(
            f"""
            CREATE TEMP TABLE overlay_keep AS
            SELECT o."fromId" AS fromId, o."toId" AS toId, o.type AS type,
                   o.props AS props, {KIND_CASE.replace('labels', 'a.labels')} AS fromKind,
                   {KIND_CASE.replace('labels', 'b.labels')} AS toKind
            FROM read_json(?, format='newline_delimited', columns={{
              'fromId':'VARCHAR','toId':'VARCHAR','type':'VARCHAR','props':'JSON'
            }}) o
            JOIN canonical_entities a ON a.stable_id = o."fromId"
            JOIN canonical_entities b ON b.stable_id = o."toId"
            """, [str(args.overlay.resolve())],
        )
    try:
        if not args.duckdb_only:
            patch_neo4j(con, args.neo4j_env_file.resolve())
    finally:
        con.close()


if __name__ == "__main__":
    main()
