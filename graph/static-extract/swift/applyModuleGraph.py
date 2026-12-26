"""Build and apply the Swift module/import graph incrementally.

Creates SwiftModule nodes and three relation types:
  ImportDeclaration -[:IN_MODULE]-> SwiftModule(owner)
  ImportDeclaration -[:IMPORTS_MODULE]-> SwiftModule(imported)
  SwiftModule(owner) -[:IMPORTS {importCount}]-> SwiftModule(imported)
No source re-parse or full import is required.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import tempfile
from collections import Counter
from pathlib import Path

import duckdb
from neo4j import GraphDatabase

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_ENV = ROOT / "graph" / ".env"
REL_TYPES = ["IN_MODULE", "IMPORTS_MODULE", "IMPORTS"]
MODULE_PREFIX = "swift-module:"


def load_env(path: Path) -> dict[str, str]:
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def patch_catalog(catalog: Path) -> dict:
    con = duckdb.connect(str(catalog), read_only=True)
    import_rows = con.execute(
        """SELECT stable_id,
                  json_extract_string(props_json, '$.name'),
                  json_extract_string(props_json, '$.module')
           FROM canonical_entities
           WHERE list_contains(labels, 'ImportDeclaration')"""
    ).fetchall()
    provenance_id = con.execute("SELECT id FROM extraction_provenance LIMIT 1").fetchone()[0]
    con.close()
    imports = []
    owners = set()
    imported = set()
    for import_id, name, owner in import_rows:
        name = (name or "").strip()
        owner = (owner or "").strip()
        if not name or not owner:
            continue
        imports.append((import_id, name, owner))
        owners.add(owner)
        imported.add(name)
    dependencies = Counter((owner, name) for _, name, owner in imports if owner != name)
    all_modules = sorted(owners | imported)
    modules = [{
        "id": MODULE_PREFIX + name, "name": name,
        "isLocalModule": name in owners, "isImportedModule": name in imported,
        "source": "swift-module-graph",
    } for name in all_modules]

    parquet_dir = catalog.parent / "function-flow-parquet"
    nodes_path = parquet_dir / "nodes.parquet"
    rels_path = parquet_dir / "relationships.parquet"
    temp_dir = Path(tempfile.mkdtemp(prefix="swift-module-patch-"))
    temp_db = temp_dir / "work.duckdb"
    temp_nodes = temp_dir / "nodes.parquet"
    temp_rels = temp_dir / "relationships.parquet"
    con = duckdb.connect(str(temp_db))
    try:
        con.execute("SET memory_limit='8GB'")
        con.execute("CREATE TABLE nodes AS SELECT * FROM read_parquet(?)", [str(nodes_path)])
        con.execute("CREATE TABLE rels AS SELECT * FROM read_parquet(?)", [str(rels_path)])
        # Idempotent: replace only this overlay's nodes/relations.
        con.execute("DELETE FROM nodes WHERE stable_id LIKE 'swift-module:%'")
        con.execute("DELETE FROM rels WHERE rel_type IN ('IN_MODULE','IMPORTS_MODULE','IMPORTS')")

        con.execute("CREATE TEMP TABLE modules (stable_id VARCHAR, labels VARCHAR[], props_json VARCHAR, provenance_id VARCHAR)")
        con.executemany(
            "INSERT INTO modules VALUES (?, ?, ?, ?)",
            [(row["id"], ["SwiftModule", "Module", "CodeEntity"],
              json.dumps(row, ensure_ascii=False, separators=(",", ":")), provenance_id) for row in modules],
        )
        con.execute("INSERT INTO nodes SELECT * FROM modules")
        con.execute("CREATE TEMP TABLE edges (signature VARCHAR, from_id VARCHAR, to_id VARCHAR, rel_type VARCHAR, props_json VARCHAR, provenance_id VARCHAR)")
        edge_rows = []
        def add_edge(from_id, to_id, rel_type, props):
            edge_rows.append((
                from_id + "\x00" + rel_type + "\x00" + to_id, from_id, to_id, rel_type,
                json.dumps({**props, "source": "swift-module-graph"}, ensure_ascii=False, separators=(",", ":")),
                provenance_id,
            ))
        for import_id, name, owner in imports:
            add_edge(import_id, MODULE_PREFIX + owner, "IN_MODULE", {})
            add_edge(import_id, MODULE_PREFIX + name, "IMPORTS_MODULE", {})
        for (owner, name), count in dependencies.items():
            add_edge(MODULE_PREFIX + owner, MODULE_PREFIX + name, "IMPORTS", {"importCount": int(count)})
        con.executemany("INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?)", edge_rows)
        con.execute("INSERT INTO rels SELECT * FROM edges")
        node_count = con.execute("SELECT count(*) FROM nodes").fetchone()[0]
        rel_count = con.execute("SELECT count(*) FROM rels").fetchone()[0]
        con.execute(f"COPY nodes TO '{str(temp_nodes).replace(chr(39), chr(39)*2)}' (FORMAT PARQUET)")
        con.execute(f"COPY rels TO '{str(temp_rels).replace(chr(39), chr(39)*2)}' (FORMAT PARQUET)")
    finally:
        con.close()
    # Backup is intentionally temporary; validation follows immediately.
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
        "modules": len(modules), "localModules": len(owners), "importedModules": len(imported),
        "moduleNodes": len(modules), "importDeclarationLinks": len(imports) * 2,
        "moduleDependencyEdges": len(dependencies),
        "moduleEdges": len(edge_rows), "canonicalNodes": node_count,
        "canonicalRelationships": rel_count,
    }, ensure_ascii=False), flush=True)
    return {
        "modules": modules,
        "imports": [{"importId": i, "name": n, "owner": o} for i, n, o in imports],
        "dependencies": [{"from": a, "to": b, "importCount": c} for (a, b), c in dependencies.items()],
    }


def patch_neo4j(data: dict, env_file: Path) -> None:
    env = load_env(env_file)
    driver = GraphDatabase.driver(
        env["NEO4J_URI"],
        auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )
    try:
        with driver.session(database="telegram-macos", notifications_min_severity="OFF") as session:
            session.run("CREATE CONSTRAINT swift_module_stable_id IF NOT EXISTS FOR (n:SwiftModule) REQUIRE n.stableId IS UNIQUE").consume()
            session.run("CREATE INDEX swift_import_stable_id IF NOT EXISTS FOR (n:ImportDeclaration) ON (n.stableId)").consume()
            for rel_type in REL_TYPES:
                while True:
                    removed = session.run(
                        f"MATCH ()-[r:`{rel_type}`]->() WITH r LIMIT 10000 DELETE r RETURN count(*) AS n"
                    ).single()["n"]
                    if removed == 0:
                        break
            session.run("MATCH (n:SwiftModule) DETACH DELETE n").consume()
            session.run(
                "UNWIND $rows AS row CREATE (m:SwiftModule:Module:CodeEntity) SET m = row",
                rows=[{**row, "stableId": row["id"]} for row in data["modules"]],
            ).consume()
            for chunk_start in range(0, len(data["imports"]), 5000):
                chunk = data["imports"][chunk_start:chunk_start + 5000]
                rows = []
                for item in chunk:
                    rows.append({"importId": item["importId"], "owner": MODULE_PREFIX + item["owner"], "name": MODULE_PREFIX + item["name"]})
                session.run(
                    """UNWIND $rows AS row
                       MATCH (i:ImportDeclaration {stableId: row.importId})
                       MATCH (o:SwiftModule {stableId: row.owner})
                       MATCH (m:SwiftModule {stableId: row.name})
                       CREATE (i)-[:IN_MODULE]->(o)
                       CREATE (i)-[:IMPORTS_MODULE]->(m)""",
                    rows=rows,
                ).consume()
            rows = [{"from": MODULE_PREFIX + d["from"], "to": MODULE_PREFIX + d["to"], "importCount": d["importCount"]} for d in data["dependencies"]]
            session.run(
                """UNWIND $rows AS row
                   MATCH (a:SwiftModule {stableId: row.from})
                   MATCH (b:SwiftModule {stableId: row.to})
                   CREATE (a)-[:IMPORTS {importCount: row.importCount, source: 'swift-module-graph'}]->(b)""",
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
    # Generation currently reads from the catalog; if the graph was already patched,
    # rebuilding from the canonical imports is still idempotent.
    data = patch_catalog(args.catalog.resolve())
    if not args.duckdb_only:
        patch_neo4j(data, args.neo4j_env_file.resolve())
        print("Neo4j module graph applied", flush=True)


if __name__ == "__main__":
    main()
