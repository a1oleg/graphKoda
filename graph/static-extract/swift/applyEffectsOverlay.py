"""Apply Call effect properties (await/try) incrementally to Swift Parquet and Neo4j."""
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
DEFAULT_OVERLAY = ROOT.parent / "graphKoda-data" / "telegram-macos" / "logs" / "swift-effects-overlay.jsonl"
DEFAULT_ENV = ROOT / "graph" / ".env"


def load_env(path: Path) -> dict[str, str]:
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def patch_parquet(catalog: Path, overlay: Path) -> int:
    parquet_dir = catalog.parent / "function-flow-parquet"
    nodes_path = parquet_dir / "nodes.parquet"
    temp_dir = Path(tempfile.mkdtemp(prefix="swift-effects-patch-"))
    temp_db = temp_dir / "work.duckdb"
    temp_nodes = temp_dir / "nodes.parquet"
    con = duckdb.connect(str(temp_db))
    try:
        con.execute("SET memory_limit='8GB'")
        con.execute("CREATE TABLE nodes AS SELECT * FROM read_parquet(?)", [str(nodes_path)])
        con.execute(
            """CREATE TEMP TABLE updates AS
               SELECT id, props::JSON AS props FROM read_json(?, format='newline_delimited', columns={
                 'id':'VARCHAR','props':'JSON'
               })""",
            [str(overlay)],
        )
        total = con.execute("SELECT count(*) FROM updates").fetchone()[0]
        missing = con.execute(
            "SELECT count(*) FROM updates u LEFT JOIN nodes n ON n.stable_id=u.id AND list_contains(n.labels,'Call') WHERE n.stable_id IS NULL"
        ).fetchone()[0]
        if missing:
            raise RuntimeError(f"{missing} effect updates have no Call node")
        con.execute(
            """UPDATE nodes SET props_json = json_merge_patch(CAST(props_json AS JSON), CAST(u.props AS JSON))::VARCHAR
               FROM updates u WHERE nodes.stable_id = u.id AND list_contains(nodes.labels,'Call')"""
        )
        con.execute(f"COPY nodes TO '{str(temp_nodes).replace(chr(39), chr(39)*2)}' (FORMAT PARQUET)")
    finally:
        con.close()
    os.replace(temp_nodes, nodes_path)
    shutil.rmtree(temp_dir, ignore_errors=True)
    return total


def patch_neo4j(overlay: Path, env_file: Path) -> None:
    env = load_env(env_file)
    driver = GraphDatabase.driver(
        env["NEO4J_URI"],
        auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
        notifications_min_severity="OFF",
    )
    try:
        with driver.session(database="telegram-macos", notifications_min_severity="OFF") as session:
            session.run("CREATE INDEX swift_cfg_call_stable_id IF NOT EXISTS FOR (n:Call) ON (n.stableId)").consume()
            batches = []
            with overlay.open(encoding="utf-8") as handle:
                for line in handle:
                    if not line.strip():
                        continue
                    row = json.loads(line)
                    batches.append(row)
                    if len(batches) < 5000:
                        continue
                    session.run(
                        "UNWIND $rows AS row MATCH (c:Call {stableId: row.id}) SET c += row.props",
                        rows=batches,
                    ).consume()
                    batches = []
            if batches:
                session.run(
                    "UNWIND $rows AS row MATCH (c:Call {stableId: row.id}) SET c += row.props",
                    rows=batches,
                ).consume()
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
    total = None
    if not args.neo4j_only:
        total = patch_parquet(args.catalog.resolve(), args.overlay.resolve())
        print("updated Parquet Call nodes", total, flush=True)
    if not args.duckdb_only:
        patch_neo4j(args.overlay.resolve(), args.neo4j_env_file.resolve())
        print("updated Neo4j Call nodes", flush=True)


if __name__ == "__main__":
    main()
