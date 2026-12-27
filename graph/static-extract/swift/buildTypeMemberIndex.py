"""Build a conservative cross-file syntactic type-member index.

Only (type name, property name) pairs that resolve to exactly one
PropertyDeclaration in the canonical Swift graph are exported. Ambiguous names
across modules/files are omitted rather than guessed.
"""
from __future__ import annotations

import argparse
import json
import re
from collections import defaultdict
from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_OUTPUT = ROOT.parent / "graphKoda-data" / "telegram-macos" / "logs" / "swift-type-member-index.json"


def simple_type_name(text: str | None) -> str | None:
    cleaned = re.sub(r"@\w+(?:\([^)]*\))?\s*", "", text or "")
    cleaned = re.sub(r"\b(?:inout|borrowing|consuming|sendable)\b", "", cleaned).strip()
    match = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)(?:<.*>)?[?!]?", cleaned)
    return match.group(1) if match else None


def is_callback_collection(type_text: str | None) -> bool:
    compact = re.sub(r"\s+", "", type_text or "")
    if "->" not in compact:
        return False
    return compact.startswith("[") or bool(re.match(
        r"^(?:Array|Set|Dictionary|ContiguousArray|ArraySlice|Repeated|AnySequence|AnyCollection)<",
        compact,
    ))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=DEFAULT_CATALOG)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    con = duckdb.connect(str(args.catalog.resolve()), read_only=True)
    rows = con.execute(
        """
        SELECT json_extract_string(t.props_json, '$.name') AS type_name,
               json_extract_string(p.props_json, '$.name') AS property_name,
               p.stable_id AS property_id,
               json_extract_string(p.props_json, '$.typeText') AS type_text
        FROM canonical_entities t
        JOIN canonical_relationships r
          ON r.from_id = t.stable_id AND r.rel_type = 'HAS_MEMBER'
        JOIN canonical_entities p
          ON p.stable_id = r.to_id AND list_contains(p.labels, 'PropertyDeclaration')
        WHERE json_extract_string(t.props_json, '$.name') IS NOT NULL
          AND json_extract_string(p.props_json, '$.name') IS NOT NULL
        """
    ).fetchall()
    con.close()
    candidates = defaultdict(set)
    for type_name, property_name, property_id, _ in rows:
        candidates[(type_name, property_name)].add(property_id)
    grouped = defaultdict(dict)
    ambiguous = 0
    for type_name, property_name, property_id, type_text in rows:
        if len(candidates[(type_name, property_name)]) != 1:
            continue
        if property_name in grouped[type_name]:
            continue
        grouped[type_name][property_name] = {
            "id": property_id,
            "typeName": simple_type_name(type_text),
            "isFunctionType": "->" in (type_text or "") or "@autoclosure" in (type_text or ""),
            "isCallbackCollection": is_callback_collection(type_text),
        }
    for ids in candidates.values():
        if len(ids) > 1:
            ambiguous += 1
    output = {"typeMembers": {type_name: members for type_name, members in sorted(grouped.items())}}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(json.dumps({
        "output": str(args.output), "propertyRows": len(rows),
        "types": len(grouped), "members": sum(len(v) for v in grouped.values()),
        "ambiguousTypePropertyPairs": ambiguous,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
