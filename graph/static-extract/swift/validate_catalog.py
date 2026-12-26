#!/usr/bin/env python3
"""Structural validation for the isolated Telegram macOS canonical catalog."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import duckdb

SCRIPT_DIR = Path(__file__).resolve().parent
GRAPH_KODA_ROOT = SCRIPT_DIR.parents[2]


def default_data_root() -> Path:
    return (GRAPH_KODA_ROOT.parent / "graphKoda-data" / "telegram-macos").resolve()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", type=Path, default=default_data_root())
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()
    data_root = args.data_root.resolve()
    database = data_root / "cache" / "function-flow.duckdb"
    if not database.is_file():
        raise FileNotFoundError(database)
    con = duckdb.connect(str(database), read_only=True)
    failures: list[str] = []
    checks: dict[str, object] = {}
    try:
        counts = {
            str(name): int(value)
            for name, value in con.execute("SELECT name, value FROM staging_stats ORDER BY name").fetchall()
        }
        provenance_rows = con.execute("SELECT id, metadata_json FROM extraction_provenance").fetchall()
        provenance = [{"id": row[0], **json.loads(row[1])} for row in provenance_rows]
        checks["stagingCounts"] = counts
        checks["provenanceCount"] = len(provenance)
        checks["provenance"] = provenance

        actual_nodes = con.execute("SELECT count(*) FROM canonical_entities").fetchone()[0]
        actual_relationships = con.execute("SELECT count(*) FROM canonical_relationships").fetchone()[0]
        checks["actualNodes"] = actual_nodes
        checks["actualRelationships"] = actual_relationships
        if actual_nodes != counts.get("canonicalEntities"):
            failures.append(f"node count mismatch: actual={actual_nodes} stats={counts.get('canonicalEntities')}")
        if actual_relationships != counts.get("canonicalRelationships"):
            failures.append(f"relationship count mismatch: actual={actual_relationships} stats={counts.get('canonicalRelationships')}")
        if len(provenance) == 0:
            failures.append("no extraction provenance")

        duplicate_nodes = con.execute(
            "SELECT count(*) FROM (SELECT stable_id FROM canonical_entities GROUP BY 1 HAVING count(*) > 1)"
        ).fetchone()[0]
        duplicate_rels = con.execute(
            "SELECT count(*) FROM (SELECT signature FROM canonical_relationships GROUP BY 1 HAVING count(*) > 1)"
        ).fetchone()[0]
        checks["duplicateNodeIds"] = int(duplicate_nodes)
        checks["duplicateRelationshipSignatures"] = int(duplicate_rels)
        if duplicate_nodes:
            failures.append(f"{duplicate_nodes} duplicate canonical node IDs")
        if duplicate_rels:
            failures.append(f"{duplicate_rels} duplicate canonical relationship signatures")

        missing_endpoints = con.execute(
            """
            WITH ids AS (SELECT stable_id FROM canonical_entities)
            SELECT count(*) FROM canonical_relationships r
            WHERE NOT EXISTS (SELECT 1 FROM ids WHERE ids.stable_id = r.from_id)
               OR NOT EXISTS (SELECT 1 FROM ids WHERE ids.stable_id = r.to_id)
            """
        ).fetchone()[0]
        checks["missingRelationshipEndpoints"] = int(missing_endpoints)
        if missing_endpoints:
            failures.append(f"{missing_endpoints} relationships reference missing endpoints")

        bad_empty_labels = con.execute(
            "SELECT count(*) FROM canonical_entities WHERE len(labels) = 0"
        ).fetchone()[0]
        bad_null_provenance = con.execute(
            "SELECT count(*) FROM canonical_entities WHERE provenance_id IS NULL"
        ).fetchone()[0] + con.execute(
            "SELECT count(*) FROM canonical_relationships WHERE provenance_id IS NULL"
        ).fetchone()[0]
        bad_json = con.execute(
            "SELECT count(*) FROM canonical_entities WHERE try_cast(props_json AS JSON) IS NULL"
        ).fetchone()[0] + con.execute(
            "SELECT count(*) FROM canonical_relationships WHERE try_cast(props_json AS JSON) IS NULL"
        ).fetchone()[0]
        checks["emptyLabelNodes"] = int(bad_empty_labels)
        checks["nullProvenanceRows"] = int(bad_null_provenance)
        checks["invalidJsonPropsRows"] = int(bad_json)
        for name, value in [("emptyLabelNodes", bad_empty_labels), ("nullProvenanceRows", bad_null_provenance), ("invalidJsonPropsRows", bad_json)]:
            if value:
                failures.append(f"{value} rows violate {name}")

        nodes_by_kind = {
            str(row[0]): int(row[1])
            for row in con.execute(
                "SELECT json_extract_string(props_json, '$.swiftKind'), count(*) FROM canonical_entities GROUP BY 1 ORDER BY 2 DESC"
            ).fetchall()
        }
        rels_by_type = {
            str(row[0]): int(row[1])
            for row in con.execute(
                "SELECT rel_type, count(*) FROM canonical_relationships GROUP BY 1 ORDER BY 2 DESC"
            ).fetchall()
        }
        checks["nodesByKind"] = nodes_by_kind
        checks["relationshipsByType"] = rels_by_type
        checks["callResolution"] = {
            str(row[0]): int(row[1])
            for row in con.execute(
                """
                SELECT json_extract_string(props_json, '$.resolutionStatus'), count(*)
                FROM canonical_entities
                WHERE list_contains(labels, 'Call')
                GROUP BY 1 ORDER BY 2 DESC
                """
            ).fetchall()
        }
        checks["callResolutionReasons"] = {
            str(row[0]): int(row[1])
            for row in con.execute(
                """
                SELECT coalesce(json_extract_string(props_json, '$.resolutionReason'), '<none>'), count(*)
                FROM canonical_entities
                WHERE list_contains(labels, 'Call')
                  AND coalesce(json_extract_string(props_json, '$.resolutionStatus'), '') NOT IN ('resolved', 'constructor')
                GROUP BY 1 ORDER BY 2 DESC
                """
            ).fetchall()
        }

        # Endpoint semantic contracts for the relationships that drive function-flow queries.
        bad_calls_targets = con.execute(
            """
            SELECT count(*) FROM canonical_relationships r
            JOIN canonical_entities t ON t.stable_id = r.to_id
            WHERE r.rel_type = 'CALLS' AND NOT list_contains(t.labels, 'Fn')
            """
        ).fetchone()[0]
        bad_enclosed_targets = con.execute(
            """
            SELECT count(*) FROM canonical_relationships r
            JOIN canonical_entities t ON t.stable_id = r.to_id
            WHERE r.rel_type = 'ENCLOSED_BY' AND NOT list_contains(t.labels, 'Fn')
            """
        ).fetchone()[0]
        bad_param_targets = con.execute(
            """
            SELECT count(*) FROM canonical_relationships r
            JOIN canonical_entities t ON t.stable_id = r.to_id
            WHERE r.rel_type = 'HAS_PARAMETER' AND NOT list_contains(t.labels, 'Parameter')
            """
        ).fetchone()[0]
        checks["invalidTargetKinds"] = {
            "CALLS": int(bad_calls_targets), "ENCLOSED_BY": int(bad_enclosed_targets), "HAS_PARAMETER": int(bad_param_targets),
        }
        for key, value in checks["invalidTargetKinds"].items():
            if value:
                failures.append(f"{value} {key} edges point to an invalid target label")

        update_peers = con.execute(
            """
            SELECT stable_id, json_extract_string(props_json, '$.name')
            FROM canonical_entities
            WHERE list_contains(labels, 'Fn') AND json_extract_string(props_json, '$.name') = 'updatePeers'
            """
        ).fetchall()
        checks["updatePeersFn"] = [{"id": row[0], "name": row[1]} for row in update_peers]
        for row in update_peers:
            calls = con.execute(
                """
                SELECT count(*) FROM canonical_relationships r
                WHERE r.from_id IN (
                    SELECT c.stable_id FROM canonical_entities c
                    JOIN canonical_relationships e ON e.from_id = c.stable_id
                    WHERE list_contains(c.labels, 'Call') AND e.rel_type = 'ENCLOSED_BY' AND e.to_id = ?
                ) AND r.rel_type = 'CALLS'
                """,
                [row[0]],
            ).fetchone()[0]
            if calls == 0:
                failures.append(f"updatePeers {row[0]} has no resolved CALLS")

        result = {"ok": len(failures) == 0, "failures": failures, "checks": checks}
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({
            "ok": result["ok"], "failures": failures,
            "nodes": actual_nodes, "relationships": actual_relationships,
            "nodesByKind": nodes_by_kind, "relationshipsByType": rels_by_type,
            "callResolution": checks["callResolution"],
            "callResolutionReasons": checks["callResolutionReasons"],
            "duplicateNodeIds": checks["duplicateNodeIds"],
            "duplicateRelationshipSignatures": checks["duplicateRelationshipSignatures"],
            "missingRelationshipEndpoints": checks["missingRelationshipEndpoints"],
            "invalidTargetKinds": checks["invalidTargetKinds"],
            "updatePeersFn": checks["updatePeersFn"],
        }, ensure_ascii=False, indent=2))
        return 0 if result["ok"] else 1
    finally:
        con.close()


if __name__ == "__main__":
    raise SystemExit(main())
