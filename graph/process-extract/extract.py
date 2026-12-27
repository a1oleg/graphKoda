#!/usr/bin/env python3
"""Extract deterministic CFG processes for Swift functions from the canonical graph.

The extractor reads only graph facts (DuckDB/Parquet), never source files.
A process is one root Fn plus all events reachable through CFG edges and
inline callback bodies (closures passed to a call or invoked locally).
Resolved/semantic/dynamic call targets are attached to Call events.

Run from repository root with the local venv, for example:
  .venv/Scripts/python.exe graph/process-extract/extract.py --name updatePeersCustom
  .venv/Scripts/python.exe graph/process-extract/extract.py --list updatePeers
  .venv/Scripts/python.exe graph/process-extract/extract.py --function <stableId> --out out.json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import duckdb

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CATALOG = ROOT.parent / "graphKoda-data" / "telegram-macos" / "cache" / "function-flow.duckdb"
DEFAULT_OUT_DIR = ROOT.parent / "graphKoda-data" / "process-extract"
SCHEMA = "graphKoda.swiftProcess.v1"

CFG_RELATIONS = (
    "NEXT", "TRUE", "FALSE", "OPTION_CASE", "OPTION_DEFAULT", "CATCH", "DEFER_EXECUTES",
)
INLINE_CALLBACK_RELATIONS = ("CALLBACK_ARGUMENT", "INVOKES_CLOSURE")
CALL_RELATIONS = (
    "CALLS", "SEMANTIC_CALL_TARGET", "DYNAMIC_CALL_TARGET",
    "INVOKES_CLOSURE", "INVOKES_CALLBACK_PARAMETER",
    "INVOKES_CALLBACK_PROPERTY", "INVOKES_CALLBACK_IN_CONTAINER",
)
EXPRESSION_CALL_RELATIONS = ("ASSIGNMENT_CALL", "RETURN_CALL", "ARGUMENT_CALL", "RECEIVER_CALL")


def _json(value: str | None) -> dict[str, Any]:
    if not value:
        return {}
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _short(value: Any, limit: int = 800) -> Any:
    if not isinstance(value, str):
        return value
    return value if len(value) <= limit else value[: limit - 1] + "…"


def _kind(labels: list[str]) -> str | None:
    if "Fn" in labels:
        return "fn"
    if "CallbackFn" in labels:
        return "closure"
    if "Call" in labels:
        return "call"
    if "Assignment" in labels:
        return "assignment"
    if "Branch" in labels:
        return "branch"
    if "Loop" in labels:
        return "loop"
    if "Return" in labels:
        return "return"
    if "Throw" in labels:
        return "throw"
    return None


def _select_root(con: duckdb.DuckDBPyConnection, function_id: str | None, name: str | None) -> dict[str, Any]:
    if function_id:
        rows = con.execute(
            """SELECT stable_id, labels, props_json FROM canonical_entities
               WHERE stable_id = ? AND list_contains(labels, 'Fn')""",
            [function_id],
        ).fetchall()
    else:
        rows = con.execute(
            """SELECT stable_id, labels, props_json FROM canonical_entities
               WHERE list_contains(labels, 'Fn')
                 AND (json_extract_string(props_json, '$.name') = ?
                      OR json_extract_string(props_json, '$.qualifiedName') = ?)
               ORDER BY stable_id""",
            [name, name],
        ).fetchall()
    if not rows:
        raise LookupError(f"Swift Fn not found: {function_id or name}")
    if len(rows) > 1:
        candidates = [
            {"stableId": sid, "name": _json(props).get("name"),
             "qualifiedName": _json(props).get("qualifiedName"),
             "path": _json(props).get("repoRelativePath"),
             "startLine": _json(props).get("startLine")}
            for sid, _, props in rows[:30]
        ]
        raise LookupError(
            f"Ambiguous Swift Fn {name!r}; pass --function. Candidates:\n"
            + json.dumps(candidates, ensure_ascii=False, indent=2)
        )
    sid, labels, props = rows[0]
    return {"stableId": sid, "labels": labels, "props": _json(props)}


def _build_scope(con: duckdb.DuckDBPyConnection, root_id: str) -> None:
    """Materialize graph-scope tables and the recursive closure-inclusive scope."""
    con.execute(
        f"""CREATE OR REPLACE TEMP TABLE cfg_edges AS
            SELECT from_id, to_id, rel_type, props_json
            FROM canonical_relationships
            WHERE rel_type IN ({','.join(repr(item) for item in CFG_RELATIONS)})"""
    )
    con.execute(
        f"""CREATE OR REPLACE TEMP TABLE inline_callback_edges AS
            SELECT from_id, to_id, rel_type
            FROM canonical_relationships
            WHERE rel_type IN ({','.join(repr(item) for item in INLINE_CALLBACK_RELATIONS)})"""
    )
    con.execute(
        f"""CREATE OR REPLACE TEMP TABLE expression_call_edges AS
            SELECT from_id, to_id, rel_type
            FROM canonical_relationships
            WHERE rel_type IN ({','.join(repr(item) for item in EXPRESSION_CALL_RELATIONS)})"""
    )
    con.execute(
        """CREATE OR REPLACE TEMP TABLE traversal_edges AS
           SELECT from_id, to_id FROM cfg_edges
           UNION ALL
           SELECT from_id, to_id FROM inline_callback_edges"""
    )
    con.execute(
        """CREATE OR REPLACE TEMP TABLE process_ids AS
           WITH RECURSIVE reachable(id) AS (
             SELECT ?::VARCHAR AS id
             UNION
             SELECT e.to_id
             FROM reachable r
             JOIN traversal_edges e ON e.from_id = r.id
           )
           SELECT DISTINCT id FROM reachable""",
        [root_id],
    )
    con.execute(
        """CREATE OR REPLACE TEMP TABLE nested_call_ids AS
           WITH RECURSIVE nested(id) AS (
             SELECT e.to_id
             FROM expression_call_edges e
             JOIN process_ids p ON p.id = e.from_id
             UNION
             SELECT e.to_id
             FROM nested n
             JOIN expression_call_edges e ON e.from_id = n.id
           )
           SELECT DISTINCT id FROM nested"""
    )
    con.execute(
        """CREATE OR REPLACE TEMP TABLE call_scope_ids AS
           SELECT id FROM process_ids
           UNION
           SELECT id FROM nested_call_ids"""
    )


def _event_props(kind: str, props: dict[str, Any]) -> dict[str, Any]:
    event = {
        "stableId": props.get("stableId") or props.get("id"),
        "kind": kind,
        "name": props.get("name") or props.get("label"),
        "path": props.get("repoRelativePath") or props.get("repo_relative_path"),
        "startLine": props.get("startLine"),
        "startColumn": props.get("startColumn"),
        "endLine": props.get("endLine"),
        "endColumn": props.get("endColumn"),
        "syntax": _short(props.get("syntax")),
    }
    for key in (
        "branchKind", "loopKind", "resolutionStatus", "resolutionReason",
        "receiverText", "calleeName", "argumentLabels", "argumentsCount",
        "trailingClosureCount", "isAsync", "isThrowing", "callableKind",
    ):
        if props.get(key) is not None:
            event[key] = props[key]
    if kind in ("branch", "loop"):
        event["role"] = "decision" if kind == "branch" else "iteration"
    return {key: value for key, value in event.items() if value is not None}


def extract_process(catalog: Path, function_id: str | None = None, name: str | None = None) -> dict[str, Any]:
    catalog = catalog.resolve()
    con = duckdb.connect(str(catalog), read_only=True)
    try:
        con.execute("SET memory_limit='4GB'")
        root = _select_root(con, function_id, name)
        root_id = root["stableId"]
        _build_scope(con, root_id)

        entity_rows = con.execute(
            """SELECT e.stable_id, e.labels, e.props_json
               FROM canonical_entities e
               JOIN process_ids p ON p.id = e.stable_id"""
        ).fetchall()
        root_props = root["props"]
        events: list[dict[str, Any]] = []
        event_by_id: dict[str, dict[str, Any]] = {}
        for stable_id, labels, props_json in entity_rows:
            props = _json(props_json)
            kind = _kind(labels)
            if not kind:
                continue
            if stable_id == root_id:
                continue
            event = _event_props(kind, props)
            event["stableId"] = stable_id
            event["labels"] = labels
            events.append(event)
            event_by_id[stable_id] = event
        nested_rows = con.execute(
            """SELECT e.stable_id, e.labels, e.props_json
               FROM canonical_entities e
               JOIN nested_call_ids n ON n.id = e.stable_id"""
        ).fetchall()
        nested_by_id: dict[str, dict[str, Any]] = {}
        for stable_id, labels, props_json in nested_rows:
            props = _json(props_json)
            event = _event_props("call", props)
            event["stableId"] = stable_id
            event["nested"] = True
            event["labels"] = labels
            nested_by_id[stable_id] = event
        events.sort(key=lambda e: (
            e.get("startLine") if e.get("startLine") is not None else 10**9,
            e.get("startColumn") if e.get("startColumn") is not None else 10**9,
            e["stableId"],
        ))

        cfg_rows = con.execute(
            """SELECT from_id, to_id, rel_type, props_json
               FROM cfg_edges
               WHERE from_id IN (SELECT id FROM process_ids)
                 AND to_id IN (SELECT id FROM process_ids)
               ORDER BY from_id, rel_type, to_id"""
        ).fetchall()
        inline_rows = con.execute(
            """SELECT from_id, to_id, rel_type
               FROM inline_callback_edges
               WHERE from_id IN (SELECT id FROM process_ids)
                 AND to_id IN (SELECT id FROM process_ids)
               ORDER BY from_id, rel_type, to_id"""
        ).fetchall()
        edges = [
            {"from": from_id, "to": to_id, "kind": rel_type, "props": _json(props)}
            for from_id, to_id, rel_type, props in cfg_rows
        ]
        edges.extend(
            {"from": from_id, "to": to_id, "kind": rel_type, "inlineClosure": True}
            for from_id, to_id, rel_type in inline_rows
        )
        edges.sort(key=lambda e: (e["from"], e["kind"], e["to"]))

        # Call resolutions and callback target links for events in scope.
        expression_rows = con.execute(
            """SELECT from_id, to_id, rel_type
               FROM expression_call_edges
               WHERE from_id IN (SELECT id FROM call_scope_ids)
                 AND to_id IN (SELECT id FROM nested_call_ids)
               ORDER BY from_id, rel_type, to_id"""
        ).fetchall()
        expression_children: dict[str, list[tuple[str, str]]] = defaultdict(list)
        for from_id, to_id, rel_type in expression_rows:
            expression_children[from_id].append((to_id, rel_type))

        def nested_calls_for(event_id: str) -> list[dict[str, Any]]:
            result = []
            seen: set[str] = set()
            stack = list(expression_children.get(event_id, []))
            while stack:
                child_id, rel_type = stack.pop(0)
                if child_id in seen:
                    continue
                seen.add(child_id)
                child = nested_by_id.get(child_id)
                if child is not None:
                    item = {**child, "viaRelation": rel_type}
                    item.pop("nested", None)
                    result.append(item)
                stack.extend(expression_children.get(child_id, []))
            return sorted(result, key=lambda item: (
                item.get("startLine") or 0, item.get("startColumn") or 0, item["stableId"],
            ))

        resolution_rows = con.execute(
            f"""SELECT r.from_id, r.to_id, r.rel_type, r.props_json,
                       e.labels, e.props_json
                FROM canonical_relationships r
                JOIN canonical_entities e ON e.stable_id = r.to_id
                WHERE r.from_id IN (SELECT id FROM call_scope_ids)
                  AND r.rel_type IN ({','.join(repr(item) for item in CALL_RELATIONS)})
                ORDER BY r.from_id, r.rel_type, r.to_id"""
        ).fetchall()
        targets_by_call: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for from_id, to_id, rel_type, rel_props, target_labels, target_props_json in resolution_rows:
            target = _json(target_props_json)
            item = {
                "stableId": to_id,
                "name": target.get("name") or target.get("label"),
                "kind": _kind(target_labels) or ("property" if "PropertyDeclaration" in target_labels else
                                                  "parameter" if "Parameter" in target_labels else
                                                  "container" if "LocalBinding" in target_labels else
                                                  "node"),
                "relation": rel_type,
                "labels": target_labels,
                "path": target.get("repoRelativePath") or target.get("repo_relative_path"),
                "startLine": target.get("startLine"),
            }
            rel_props_map = _json(rel_props)
            for key in ("resolution", "candidate", "via", "returnType", "compiler", "genericSubstitution"):
                if rel_props_map.get(key) is not None:
                    item[key] = rel_props_map[key]
            targets_by_call[from_id].append(item)
        for call_id, targets in targets_by_call.items():
            event = event_by_id.get(call_id)
            if event is not None:
                event["targets"] = targets
            nested = nested_by_id.get(call_id)
            if nested is not None:
                nested["targets"] = targets
        for event in events:
            children = nested_calls_for(event["stableId"])
            if children:
                event["nestedCalls"] = children

        # State writes for Assignment events.
        write_rows = con.execute(
            """SELECT r.from_id, r.to_id, e.labels, e.props_json
               FROM canonical_relationships r
               JOIN canonical_entities e ON e.stable_id = r.to_id
               WHERE r.from_id IN (SELECT id FROM process_ids)
                 AND r.rel_type = 'WRITES_TO'
               ORDER BY r.from_id, r.to_id"""
        ).fetchall()
        writes_by_id: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for from_id, to_id, labels, props_json in write_rows:
            target = _json(props_json)
            item = {
                "stableId": to_id,
                "name": target.get("name") or target.get("label"),
                "kind": _kind(labels) or ("property" if "PropertyDeclaration" in labels else
                                          "local" if "LocalBinding" in labels else
                                          "parameter" if "Parameter" in labels else "node"),
                "labels": labels,
                "path": target.get("repoRelativePath") or target.get("repo_relative_path"),
                "startLine": target.get("startLine"),
            }
            writes_by_id[from_id].append(item)
        for assignment_id, writes in writes_by_id.items():
            event = event_by_id.get(assignment_id)
            if event is not None:
                event["writesTo"] = writes

        parameter_rows = con.execute(
            """SELECT p.stable_id, p.props_json
               FROM canonical_relationships r
               JOIN canonical_entities p ON p.stable_id = r.to_id
               WHERE r.from_id = ? AND r.rel_type = 'HAS_PARAMETER'
                 AND list_contains(p.labels, 'Parameter')
               ORDER BY CAST(json_extract_string(p.props_json, '$.startLine') AS INTEGER),
                        CAST(json_extract_string(p.props_json, '$.startColumn') AS INTEGER),
                        p.stable_id""",
            [root_id],
        ).fetchall()
        parameters = []
        for param_id, props_json in parameter_rows:
            props = _json(props_json)
            parameters.append({
                "stableId": param_id,
                "name": props.get("name") or props.get("label"),
                "label": props.get("label"),
                "typeText": props.get("typeText"),
                "typeBase": props.get("typeBase"),
                "index": props.get("index"),
                "hasDefault": props.get("hasDefault"),
                "variadic": props.get("variadic"),
            })

        cfg_outgoing = Counter(edge["from"] for edge in edges if edge["kind"] in CFG_RELATIONS)
        entry_events = [edge["to"] for edge in edges if edge["from"] == root_id and edge["kind"] in CFG_RELATIONS]
        exit_events = [
            event["stableId"] for event in events
            if cfg_outgoing.get(event["stableId"], 0) == 0 and event["kind"] in ("return", "throw", "call", "assignment", "branch", "loop", "closure")
        ]
        call_events = [event for event in events if event["kind"] == "call"]
        with_targets = sum(1 for event in call_events if event.get("targets"))
        semantic_calls = sum(1 for event in call_events if any(t["relation"] == "SEMANTIC_CALL_TARGET" for t in event.get("targets", [])))
        nested_calls_with_targets = {call_id for call_id, targets in targets_by_call.items() if targets} & set(nested_by_id)
        diagnostics = {
            "eventCount": len(events),
            "edgeCount": len(edges),
            "callCount": len(call_events),
            "callsWithTargets": with_targets,
            "semanticCallTargets": semantic_calls,
            "nestedCallCount": len(nested_by_id),
            "nestedCallsWithTargets": len(nested_calls_with_targets),
            "branchCount": sum(1 for event in events if event["kind"] == "branch"),
            "loopCount": sum(1 for event in events if event["kind"] == "loop"),
            "closureCount": sum(1 for event in events if event["kind"] == "closure"),
            "eventsByKind": dict(sorted(Counter(event["kind"] for event in events).items())),
            "edgesByKind": dict(sorted(Counter(edge["kind"] for edge in edges).items())),
            "truncated": False,
        }
        provenance_id = None
        try:
            provenance_id = con.execute("SELECT id FROM extraction_provenance LIMIT 1").fetchone()[0]
        except Exception:
            provenance_id = None
        process_id = "swift-process:" + hashlib.sha1(root_id.encode("utf-8")).hexdigest()[:16]
        return {
            "schema": SCHEMA,
            "processId": process_id,
            "root": {
                "stableId": root_id,
                "name": root_props.get("name"),
                "qualifiedName": root_props.get("qualifiedName"),
                "ownerType": root_props.get("ownerType"),
                "path": root_props.get("repoRelativePath") or root_props.get("repo_relative_path"),
                "startLine": root_props.get("startLine"),
                "endLine": root_props.get("endLine"),
                "signature": root_props.get("signature"),
                "returnType": root_props.get("returnType"),
                "returnTypeBase": root_props.get("returnTypeBase"),
                "accessLevel": root_props.get("accessLevel"),
                "callableKind": root_props.get("callableKind"),
                "isAsync": root_props.get("isAsync"),
                "isThrowing": root_props.get("isThrowing"),
                "isGeneric": root_props.get("isGeneric"),
            },
            "parameters": parameters,
            "events": events,
            "edges": edges,
            "entryEventIds": sorted(set(entry_events)),
            "exitEventIds": sorted(set(exit_events)),
            "stateAccess": [
                {"eventId": event_id, "writesTo": writes}
                for event_id, writes in sorted(writes_by_id.items())
                if event_id in event_by_id
            ],
            "diagnostics": diagnostics,
            "graphProvenanceId": provenance_id,
        }
    finally:
        con.close()


def list_functions(catalog: Path, query: str) -> list[dict[str, Any]]:
    con = duckdb.connect(str(catalog.resolve()), read_only=True)
    try:
        rows = con.execute(
            """SELECT stable_id, props_json FROM canonical_entities
               WHERE list_contains(labels, 'Fn')
                 AND (json_extract_string(props_json, '$.name') LIKE ?
                      OR json_extract_string(props_json, '$.qualifiedName') LIKE ?)
               ORDER BY stable_id LIMIT 100""",
            [f"%{query}%", f"%{query}%"],
        ).fetchall()
        result = []
        for stable_id, props_json in rows:
            props = _json(props_json)
            result.append({
                "stableId": stable_id,
                "name": props.get("name"),
                "qualifiedName": props.get("qualifiedName"),
                "path": props.get("repoRelativePath"),
                "startLine": props.get("startLine"),
                "endLine": props.get("endLine"),
                "signature": props.get("signature"),
            })
        return result
    finally:
        con.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--catalog", type=Path, default=DEFAULT_CATALOG)
    parser.add_argument("--function", help="root Fn stableId")
    parser.add_argument("--name", help="root Fn name or qualifiedName")
    parser.add_argument("--list", dest="list_query", help="search Fn names and exit")
    parser.add_argument("--out", type=Path)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    args = parser.parse_args(argv)
    if args.list_query:
        print(json.dumps(list_functions(args.catalog, args.list_query), ensure_ascii=False, indent=2))
        return 0
    if not (args.function or args.name):
        parser.error("pass --function, --name, or --list")
    process = extract_process(args.catalog, args.function, args.name)
    out = args.out
    if out is None:
        args.out_dir.mkdir(parents=True, exist_ok=True)
        out = args.out_dir / f"{process['processId'].split(':', 1)[1]}.process.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(process, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "processId": process["processId"],
        "root": process["root"]["name"],
        "qualifiedName": process["root"]["qualifiedName"],
        "output": str(out),
        "diagnostics": process["diagnostics"],
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
