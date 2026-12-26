"""Incremental call-site argument/callback bindings for the Swift graph.

Uses only facts already in the canonical catalog:
- resolved Call.calleeStableId + argumentLabels;
- callee Parameter nodes (ownerCallableStableId, index, externalName, typeText);
- AST_CHILD Call -> CallbackFn closure links.

It writes a JSONL overlay; applyCfgOverlay.py applies it without a full import.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import duckdb


ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_OUTPUT = ROOT.parent / "graphKoda-data" / "telegram-macos" / "logs" / "swift-binding-overlay.jsonl"


def write_edge(out, from_id, to_id, edge_type, props):
    out.write(json.dumps({
        "fromId": from_id, "toId": to_id, "type": edge_type, "props": props,
    }, ensure_ascii=False, separators=(",", ":")) + "\n")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=DEFAULT_CATALOG)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    con = duckdb.connect(str(args.catalog.resolve()), read_only=True)
    parameters: dict[str, dict[int, dict]] = {}
    p_rows = con.execute(
        """
        SELECT stable_id,
               json_extract_string(props_json, '$.ownerCallableStableId'),
               json_extract_string(props_json, '$.externalName'),
               json_extract_string(props_json, '$.typeText'),
               json_extract_string(props_json, '$.index')
        FROM canonical_entities
        WHERE list_contains(labels, 'Parameter')
          AND json_extract_string(props_json, '$.ownerCallableStableId') IS NOT NULL
        """
    ).fetchall()
    for stable_id, owner, external, type_text, index in p_rows:
        if index is None:
            continue
        parameters.setdefault(owner, {})[int(index)] = {
            "stableId": stable_id, "externalName": external or "", "typeText": type_text or "",
        }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8") as out:
        bound = skipped = callbacks = 0
        cursor = con.execute(
            """
            SELECT stable_id,
                   json_extract_string(props_json, '$.calleeStableId') AS target,
                   json_extract_string(props_json, '$.argumentLabels') AS labels_json
            FROM canonical_entities
            WHERE list_contains(labels, 'Call')
              AND json_extract_string(props_json, '$.calleeStableId') IS NOT NULL
              AND json_extract_string(props_json, '$.argumentLabels') IS NOT NULL
            """
        )
        while True:
            rows = cursor.fetchmany(5000)
            if not rows:
                break
            for call_id, target, labels_json in rows:
                try:
                    labels = json.loads(labels_json or "[]")
                except json.JSONDecodeError:
                    skipped += 1
                    continue
                p = parameters.get(target)
                if not p or len(labels) != len(p):
                    skipped += 1
                    continue
                matched = []
                for position, label in enumerate(labels):
                    param = p.get(position)
                    if not param:
                        matched = []
                        break
                    external = param["externalName"]
                    if label == "":
                        if external not in ("_", "", None):
                            matched = []
                            break
                    elif label == "<trailing-closure>":
                        if "->" not in param["typeText"] and "@autoclosure" not in param["typeText"]:
                            matched = []
                            break
                    elif external != label:
                        matched = []
                        break
                    matched.append((position, label, param))
                if not matched:
                    skipped += 1
                    continue
                for position, label, param in matched:
                    props = {
                        "position": position, "label": label,
                        "basis": "label+position", "source": "swift-call-bindings",
                    }
                    write_edge(out, call_id, param["stableId"], "ARGUMENT_BINDS_TO", props)
                    bound += 1
                    if label == "<trailing-closure>":
                        write_edge(out, call_id, param["stableId"], "CALLBACK_PARAMETER", props)
                        callbacks += 1

        # A closure expression directly emitted under a call is a callback
        # argument of that call (AST relation, not a name heuristic).
        closure_rows = con.execute(
            """
            SELECT r.from_id AS call_id, r.to_id AS closure_id
            FROM canonical_relationships r
            JOIN canonical_entities c ON c.stable_id = r.from_id AND list_contains(c.labels, 'Call')
            JOIN canonical_entities cl ON cl.stable_id = r.to_id AND list_contains(cl.labels, 'CallbackFn')
            WHERE r.rel_type = 'AST_CHILD'
            """
        ).fetchall()
        for call_id, closure_id in closure_rows:
            write_edge(out, call_id, closure_id, "CALLBACK_ARGUMENT", {
                "basis": "ast-child", "source": "swift-call-bindings",
            })
    print(json.dumps({
        "output": str(args.output), "parameters": len(p_rows),
        "argumentBindings": bound, "callbackParameterBindings": callbacks,
        "callbackArguments": len(closure_rows), "skippedCalls": skipped,
    }, ensure_ascii=False))
    con.close()


if __name__ == "__main__":
    main()
