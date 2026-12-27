"""Export unique Swift type-declaration names for syntactic generic overlays."""
from __future__ import annotations

import argparse
import json
from collections import defaultdict
from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_OUTPUT = ROOT.parent / "graphKoda-data" / "telegram-macos" / "logs" / "swift-type-name-index.json"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=DEFAULT_CATALOG)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    con = duckdb.connect(str(args.catalog.resolve()), read_only=True)
    rows = con.execute(
        """
        SELECT stable_id, json_extract_string(props_json, '$.name') AS name
        FROM canonical_entities
        WHERE list_contains(labels, 'TypeDeclaration')
          AND json_extract_string(props_json, '$.name') IS NOT NULL
        """
    ).fetchall()
    con.close()
    by_name = defaultdict(list)
    for stable_id, name in rows:
        if stable_id not in by_name[name]:
            by_name[name].append(stable_id)
    unique = {name: ids[0] for name, ids in sorted(by_name.items()) if len(ids) == 1}
    output = {"types": unique, "ambiguousTypeNames": sorted(name for name, ids in by_name.items() if len(ids) > 1)}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(json.dumps({
        "output": str(args.output), "typeDeclarations": len(rows),
        "uniqueTypeNames": len(unique), "ambiguousTypeNames": len(output["ambiguousTypeNames"]),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
