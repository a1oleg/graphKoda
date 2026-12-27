#!/usr/bin/env python3
"""Language-neutral process abstraction over Swift and TS process graphs.

Both adapters emit the same ``graphKoda.commonProcess.v1`` document:
  nodes[]        entry / action / decision / loop / return / throw / callback
  flow[]         next / true / false / case / default / catch / defer / callback
  calls[]        activity -> resolved/dynamic/candidate target
  stateAccess[]  activity -> read/write target
  expressionEdges[] parent activity -> nested expression call
Every fact keeps original language stable IDs and provenance.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter, defaultdict, deque
from pathlib import Path
from typing import Any

import duckdb

from extract import (
    CFG_RELATIONS,
    DEFAULT_CATALOG,
    _json,
    _select_root,
    _short,
    extract_process,
)

SCHEMA = "graphKoda.commonProcess.v1"
DEFAULT_TS_CATALOG = Path(__file__).resolve().parents[2].parent / "graphKoda-data" / "cache" / "function-flow.duckdb"
FLOW_KIND = {
    "NEXT": "next", "TRUE": "true", "FALSE": "false",
    "OPTION_CASE": "case", "OPTION_DEFAULT": "default",
    "CATCH": "catch", "DEFER_EXECUTES": "defer",
    "CALLBACK_ARGUMENT": "callback", "INVOKES_CLOSURE": "callback",
    "REJOINS": "next", "MERGES_TO": "next", "XOR_JOIN": "next",
}
TS_FLOW_RELATIONS = (
    "NEXT", "TRUE", "FALSE", "OPTION_CASE", "OPTION_DEFAULT", "CATCH",
    "REJOINS", "MERGES_TO", "XOR_JOIN",
)


def _node_id(language: str, stable_id: str) -> str:
    return f"{language}:{stable_id}"


def _confidence(relation: str | None) -> str:
    if relation in ("SEMANTIC_CALL_TARGET",):
        return "proved"
    if relation in ("CALLS", "CALL", "RESOLVES_TO", "INVOKES_CLOSURE"):
        return "syntactic"
    if relation in ("DYNAMIC_CALL_TARGET", "INVOKES_CALLBACK_PARAMETER", "INVOKES_CALLBACK_PROPERTY", "INVOKES_CALLBACK_IN_CONTAINER"):
        return "candidate"
    return "unknown"


def swift_to_common(process: dict[str, Any]) -> dict[str, Any]:
    """Lower the existing Swift CFG process JSON into the common vocabulary."""
    language = "swift"
    root = process["root"]
    root_source_id = root["stableId"]
    root_id = _node_id(language, root_source_id)

    nodes: dict[str, dict[str, Any]] = {
        root_id: {
            "id": root_id, "kind": "entry", "label": root.get("name"),
            "sourceId": root_source_id,
            "source": {"stableId": root_source_id, "path": root.get("path"),
                       "startLine": root.get("startLine"), "endLine": root.get("endLine")},
        },
    }
    event_kind = {
        "call": ("action", "call"), "assignment": ("action", "write"),
        "branch": ("decision", "branch"), "loop": ("loop", "loop"),
        "return": ("return", "return"), "throw": ("throw", "throw"),
        "closure": ("callback", "closure"),
    }
    for event in process.get("events", []):
        kind, role = event_kind.get(event["kind"], ("action", event["kind"]))
        nid = _node_id(language, event["stableId"])
        nodes[nid] = {
            "id": nid, "kind": kind, "role": role,
            "label": event.get("name") or event["kind"],
            "sourceId": event["stableId"],
            "source": {
                "stableId": event["stableId"], "path": event.get("path"),
                "startLine": event.get("startLine"), "startColumn": event.get("startColumn"),
                "endLine": event.get("endLine"), "endColumn": event.get("endColumn"),
            },
            "syntaxKind": event.get("syntaxKind"),
        }
        for nested in event.get("nestedCalls", []):
            nested_id = _node_id(language, nested["stableId"])
            if nested_id not in nodes:
                nodes[nested_id] = {
                    "id": nested_id, "kind": "action", "role": "call",
                    "label": nested.get("name"), "nested": True,
                    "sourceId": nested["stableId"],
                    "source": {
                        "stableId": nested["stableId"], "path": nested.get("path"),
                        "startLine": nested.get("startLine"), "startColumn": nested.get("startColumn"),
                        "endLine": nested.get("endLine"), "endColumn": nested.get("endColumn"),
                    },
                }

    flow = []
    for edge in process.get("edges", []):
        for raw_end in (edge["from"], edge["to"]):
            if raw_end == root_source_id:
                continue
            endpoint_id = _node_id(language, raw_end)
            if endpoint_id not in nodes:
                nodes[endpoint_id] = {
                    "id": endpoint_id, "kind": "boundary", "role": "cfg-synthetic",
                    "label": raw_end,
                    "sourceId": raw_end, "synthetic": True,
                    "source": {"stableId": raw_end},
                }
        from_id = _node_id(language, edge["from"])
        to_id = _node_id(language, edge["to"])
        if from_id not in nodes and edge["from"] == root_source_id:
            from_id = root_id
        flow.append({
            "from": from_id, "to": to_id,
            "kind": FLOW_KIND.get(edge["kind"], edge["kind"].lower()),
            "sourceRelation": edge["kind"],
        })
    # Root edges in Swift process already point from the root Fn; normalize it.
    for edge in flow:
        if edge["from"] == _node_id(language, root_source_id):
            edge["from"] = root_id

    calls = []
    for event in process.get("events", []):
        event_id = _node_id(language, event["stableId"])
        for target in event.get("targets", []):
            calls.append({
                "activityId": event_id,
                "targetId": _node_id(language, target["stableId"]),
                "targetName": target.get("name"),
                "targetKind": target.get("kind"),
                "targetPath": target.get("path"),
                "targetStartLine": target.get("startLine"),
                "relation": target.get("relation"),
                "confidence": _confidence(target.get("relation")),
                "resolution": target.get("resolution"),
                "returnType": target.get("returnType"),
                "via": target.get("via"),
                "nested": False,
            })
        for nested in event.get("nestedCalls", []):
            nested_id = _node_id(language, nested["stableId"])
            for target in nested.get("targets", []):
                calls.append({
                    "activityId": nested_id,
                    "parentActivityId": event_id,
                    "targetId": _node_id(language, target["stableId"]),
                    "targetName": target.get("name"),
                    "targetKind": target.get("kind"),
                    "targetPath": target.get("path"),
                    "targetStartLine": target.get("startLine"),
                    "relation": target.get("relation"),
                    "confidence": _confidence(target.get("relation")),
                    "resolution": target.get("resolution"),
                    "returnType": target.get("returnType"),
                    "via": target.get("via"),
                    "nested": True,
                    "viaRelation": nested.get("viaRelation"),
                })
    expression_edges = []
    for event in process.get("events", []):
        for nested in event.get("nestedCalls", []):
            expression_edges.append({
                "from": _node_id(language, event["stableId"]),
                "to": _node_id(language, nested["stableId"]),
                "kind": (nested.get("viaRelation") or "").lower() or "expression",
            })
    state_access = []
    for item in process.get("stateAccess", []):
        for write in item.get("writesTo", []):
            state_access.append({
                "activityId": _node_id(language, item["eventId"]),
                "access": "write",
                "targetId": _node_id(language, write["stableId"]),
                "targetName": write.get("name"),
                "targetKind": write.get("kind"),
                "targetPath": write.get("path"),
            })
    return {
        "schema": SCHEMA,
        "processId": _node_id(language, process["processId"]),
        "language": language,
        "root": nodes[root_id],
        "nodes": sorted(nodes.values(), key=lambda node: node["id"]),
        "flow": sorted(flow, key=lambda edge: (edge["from"], edge["kind"], edge["to"])),
        "calls": sorted(calls, key=lambda call: (call["activityId"], call["relation"] or "", call["targetId"])),
        "stateAccess": sorted(state_access, key=lambda item: (item["activityId"], item["targetId"], item["access"])),
        "expressionEdges": sorted(expression_edges, key=lambda edge: (edge["from"], edge["to"], edge["kind"])),
        "parameters": process.get("parameters", []),
        "diagnostics": process.get("diagnostics", {}),
        "graphProvenanceId": process.get("graphProvenanceId"),
    }


def _ts_activity_kind(labels: list[str], props: dict[str, Any], outgoing: set[str]) -> tuple[str, str | None]:
    syntax = props.get("syntaxKind")
    if "TRUE" in outgoing or "FALSE" in outgoing:
        return "decision", "branch"
    if "Loop" in labels:
        return "loop", "loop"
    if "Return" in labels or syntax == "ReturnStatement":
        return "return", "return"
    if "Throw" in labels:
        return "throw", "throw"
    if "Call" in labels or syntax == "CallExpression":
        return "action", "call"
    if "Assignment" in labels or syntax in ("VariableDeclaration", "ExpressionStatement", "VariableDeclarationList"):
        return "action", "write"
    return "action", "statement"


def extract_ts_process(catalog: Path, function_id: str | None = None, name: str | None = None) -> dict[str, Any]:
    """Build a common process directly from the TS canonical graph."""
    catalog = catalog.resolve()
    con = duckdb.connect(str(catalog), read_only=True)
    try:
        root = _select_root(con, function_id, name)
        root_id_raw = root["stableId"]
        root_props = root["props"]
        con.execute("CREATE OR REPLACE TEMP TABLE fn_scope_ids (id VARCHAR)")
        scope_rows = con.execute(
            """SELECT stable_id, labels, props_json FROM canonical_entities
               WHERE json_extract_string(props_json, '$.parentFnStableId') = ?""",
            [root_id_raw],
        ).fetchall()
        con.executemany("INSERT INTO fn_scope_ids VALUES (?)", [(row[0],) for row in scope_rows])
        cfg_rows = con.execute(
            f"""SELECT r.from_id, r.to_id, r.rel_type, r.props_json
               FROM canonical_relationships r
               WHERE r.rel_type IN ({','.join(repr(item) for item in TS_FLOW_RELATIONS)})
                 AND r.from_id IN (SELECT id FROM fn_scope_ids)
                 AND r.to_id IN (SELECT id FROM fn_scope_ids)
               ORDER BY r.from_id, r.rel_type, r.to_id"""
        ).fetchall()
        all_node_ids = {row[0] for row in scope_rows}
        incident_ids = {edge[0] for edge in cfg_rows} | {edge[1] for edge in cfg_rows}
        nodes_by_raw = {row[0]: row for row in scope_rows if row[0] in incident_ids}
        outgoing: dict[str, set[str]] = defaultdict(set)
        incoming: dict[str, set[str]] = defaultdict(set)
        for from_id, to_id, rel_type, _ in cfg_rows:
            outgoing[from_id].add(rel_type)
            incoming[to_id].add(rel_type)
        entry_seeds = sorted(
            node_id for node_id in incident_ids
            if outgoing.get(node_id) and not incoming.get(node_id)
        )
        # Deterministic reachability from disconnected-BFS seeds; if a TS flow
        # has no acyclic source, use every incident CFG node in that Fn.
        adjacency: dict[str, list[str]] = defaultdict(list)
        for from_id, to_id, _, _ in cfg_rows:
            adjacency[from_id].append(to_id)
        reachable: set[str] = set()
        seeds = entry_seeds or sorted(incident_ids)
        for seed in seeds:
            queue = deque([seed])
            while queue:
                current = queue.popleft()
                if current in reachable:
                    continue
                reachable.add(current)
                for target in adjacency.get(current, []):
                    if target not in reachable:
                        queue.append(target)
        reachable &= incident_ids

        root_common_id = _node_id("typescript", root_id_raw)
        nodes: dict[str, dict[str, Any]] = {
            root_common_id: {
                "id": root_common_id, "kind": "entry", "label": root_props.get("name"),
                "sourceId": root_id_raw,
                "source": {"stableId": root_id_raw, "path": root_props.get("repoRelativePath"),
                           "startLine": root_props.get("startLine"), "endLine": root_props.get("endLine")},
            },
        }
        node_props_by_raw: dict[str, dict[str, Any]] = {}
        for raw_id in sorted(reachable):
            _, labels, props_json = nodes_by_raw[raw_id]
            props = _json(props_json)
            node_props_by_raw[raw_id] = props
            kind, role = _ts_activity_kind(labels, props, outgoing.get(raw_id, set()))
            common_id = _node_id("typescript", raw_id)
            nodes[common_id] = {
                "id": common_id, "kind": kind, "role": role,
                "label": props.get("name") or props.get("label") or props.get("syntaxKind"),
                "sourceId": raw_id,
                "source": {
                    "stableId": raw_id, "path": props.get("repoRelativePath"),
                    "startLine": props.get("startLine"), "startColumn": props.get("startColumn"),
                    "endLine": props.get("endLine"), "endColumn": props.get("endColumn"),
                },
                "syntaxKind": props.get("syntaxKind"),
            }
        # TS CFG nodes are expression-level; some call expressions are not
        # incident to NEXT/TRUE/FALSE but still belong to the function scope.
        # Keep them as expression-only activity nodes so their CALLS are not
        # silently lost.
        expression_call_ids = set()
        for raw_id, labels, props_json in scope_rows:
            if raw_id in reachable:
                continue
            props = _json(props_json)
            if "Fn" in labels or "VisualProxy" in labels:
                continue
            if "Call" in labels or props.get("syntaxKind") == "CallExpression":
                expression_call_ids.add(raw_id)
                kind, role = "action", "call"
                node_props_by_raw[raw_id] = props
                nodes[_node_id("typescript", raw_id)] = {
                    "id": _node_id("typescript", raw_id),
                    "kind": kind, "role": role,
                    "label": props.get("name") or props.get("label") or props.get("syntaxKind"),
                    "sourceId": raw_id, "expressionOnly": True,
                    "source": {
                        "stableId": raw_id, "path": props.get("repoRelativePath") or props.get("repo_path"),
                        "startLine": props.get("startLine"), "startColumn": props.get("startColumn"),
                        "endLine": props.get("endLine"), "endColumn": props.get("endColumn"),
                    },
                    "syntaxKind": props.get("syntaxKind"),
                }
        expression_parents: dict[str, str] = {}
        expression_edges = []
        for raw_id in sorted(expression_call_ids):
            props = node_props_by_raw.get(raw_id, {})
            line = props.get("startLine")
            if line is None:
                continue
            same_line = [
                candidate for candidate in reachable
                if node_props_by_raw.get(candidate, {}).get("startLine") == line
            ]
            if not same_line:
                continue
            column = props.get("startColumn") or 0
            parent_raw = min(
                same_line,
                key=lambda candidate: (
                    abs((node_props_by_raw.get(candidate, {}).get("startColumn") or 0) - column),
                    candidate,
                ),
            )
            expression_parents[raw_id] = parent_raw
            expression_edges.append({
                "from": _node_id("typescript", parent_raw),
                "to": _node_id("typescript", raw_id),
                "kind": "expression",
            })
        flow = []
        for from_id, to_id, rel_type, _ in cfg_rows:
            if from_id not in reachable or to_id not in reachable:
                continue
            flow.append({
                "from": _node_id("typescript", from_id),
                "to": _node_id("typescript", to_id),
                "kind": FLOW_KIND.get(rel_type, "next"),
                "sourceRelation": rel_type,
            })
        for seed in entry_seeds:
            if seed in reachable:
                flow.append({
                    "from": root_common_id, "to": _node_id("typescript", seed),
                    "kind": "next", "sourceRelation": "function-entry",
                    "entry": True,
                })
        raw_ids = sorted(reachable | expression_call_ids)
        calls = []
        if raw_ids:
            con.execute("CREATE OR REPLACE TEMP TABLE ts_activity_ids (id VARCHAR)")
            con.executemany("INSERT INTO ts_activity_ids VALUES (?)", [(row,) for row in raw_ids])
            call_rows = con.execute(
                """SELECT r.from_id, r.to_id, r.rel_type, r.props_json,
                          e.labels, e.props_json
                   FROM canonical_relationships r
                   JOIN canonical_entities e ON e.stable_id = r.to_id
                   WHERE r.from_id IN (SELECT id FROM ts_activity_ids)
                     AND r.rel_type IN ('CALLS','CALL','RESOLVES_TO')
                   ORDER BY r.from_id, r.rel_type, r.to_id"""
            ).fetchall()
            seen_call = set()
            for from_id, to_id, rel_type, rel_props_raw, target_labels, target_props_raw in call_rows:
                key = (from_id, to_id)
                if key in seen_call:
                    continue
                seen_call.add(key)
                rel_props = _json(rel_props_raw)
                target = _json(target_props_raw)
                if "Fn" not in target_labels:
                    continue
                calls.append({
                    "activityId": _node_id("typescript", from_id),
                    **({"parentActivityId": _node_id("typescript", expression_parents[from_id]),
                        "nested": True} if from_id in expression_parents else {}),
                    "targetId": _node_id("typescript", to_id),
                    "targetName": target.get("name") or target.get("label"),
                    "targetKind": "fn" if "Fn" in target_labels else "node",
                    "targetPath": target.get("repoRelativePath") or target.get("repo_relative_path"),
                    "targetStartLine": target.get("startLine") or target.get("start_line"),
                    "relation": "CALLS" if rel_type in ("CALLS", "CALL") else "RESOLVES_TO",
                    "confidence": _confidence("CALLS" if rel_type in ("CALLS", "CALL") else "RESOLVES_TO"),
                    "resolution": rel_props.get("resolution"),
                    "returnType": rel_props.get("returnType") or rel_props.get("return_type"),
                    "via": rel_props.get("via"),
                })
            write_rows = con.execute(
                """SELECT r.from_id, r.to_id, r.rel_type, e.labels, e.props_json
                   FROM canonical_relationships r
                   JOIN canonical_entities e ON e.stable_id = r.to_id
                   WHERE r.from_id IN (SELECT id FROM ts_activity_ids)
                     AND r.rel_type IN ('WRITES_TO','READS_FROM')
                   ORDER BY r.from_id, r.rel_type, r.to_id"""
            ).fetchall()
            state_access = []
            seen_access = set()
            for from_id, to_id, rel_type, target_labels, target_props_raw in write_rows:
                access = "write" if rel_type == "WRITES_TO" else "read"
                key = (from_id, to_id, access)
                if key in seen_access:
                    continue
                seen_access.add(key)
                target = _json(target_props_raw)
                state_access.append({
                    "activityId": _node_id("typescript", from_id),
                    "access": access,
                    "targetId": _node_id("typescript", to_id),
                    "targetName": target.get("name") or target.get("label"),
                    "targetKind": "property" if "Property" in target_labels else
                                  "parameter" if "Parameter" in target_labels else "local",
                    "targetPath": target.get("repoRelativePath") or target.get("repo_relative_path"),
                })
        else:
            state_access = []
        diagnostics = {
            "nodeCount": len(nodes), "flowCount": len(flow),
            "callCount": len(calls), "stateAccessCount": len(state_access),
            "nodesByKind": dict(sorted(Counter(node["kind"] for node in nodes.values()).items())),
            "flowByKind": dict(sorted(Counter(edge["kind"] for edge in flow).items())),
            "entrySeedIds": entry_seeds,
            "rootScopeNodes": len(scope_rows),
            "rootReachableActivities": len(reachable),
            "expressionOnlyCallCount": len(expression_call_ids),
            "truncated": False,
        }
        return {
            "schema": SCHEMA,
            "processId": "typescript-process:" + root_id_raw,
            "language": "typescript",
            "root": nodes[root_common_id],
            "nodes": sorted(nodes.values(), key=lambda node: node["id"]),
            "flow": sorted(flow, key=lambda edge: (edge["from"], edge["kind"], edge["to"])),
            "calls": sorted(calls, key=lambda call: (call["activityId"], call["relation"] or "", call["targetId"])),
            "stateAccess": sorted(state_access, key=lambda item: (item["activityId"], item["targetId"], item["access"])),
            "expressionEdges": sorted(expression_edges, key=lambda edge: (edge["from"], edge["to"])),
            "parameters": [],
            "diagnostics": diagnostics,
            "graphProvenanceId": None,
        }
    finally:
        con.close()


def common_summary(process: dict[str, Any]) -> dict[str, Any]:
    nodes = process.get("nodes", [])
    return {
        "schema": process.get("schema"),
        "language": process.get("language"),
        "root": process.get("root", {}).get("label"),
        "nodeCount": len(nodes),
        "nodesByKind": dict(sorted(Counter(node["kind"] for node in nodes).items())),
        "flowCount": len(process.get("flow", [])),
        "flowByKind": dict(sorted(Counter(edge["kind"] for edge in process.get("flow", [])).items())),
        "callCount": len(process.get("calls", [])),
        "stateAccessCount": len(process.get("stateAccess", [])),
        "expressionEdgeCount": len(process.get("expressionEdges", [])),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--language", choices=("swift", "typescript"), required=True)
    parser.add_argument("--catalog", type=Path)
    parser.add_argument("--function", help="Fn stableId")
    parser.add_argument("--name", help="Fn name / qualifiedName")
    parser.add_argument("--list", dest="list_query", help="search TS Fn names")
    parser.add_argument("--out", type=Path, required=False)
    args = parser.parse_args(argv)
    if args.language == "swift":
        catalog = args.catalog or DEFAULT_CATALOG
        if args.list_query:
            from extract import list_functions
            print(json.dumps(list_functions(catalog, args.list_query), ensure_ascii=False, indent=2))
            return 0
        process = swift_to_common(extract_process(catalog, args.function, args.name))
    else:
        catalog = args.catalog or DEFAULT_TS_CATALOG
        if args.list_query:
            con = duckdb.connect(str(catalog.resolve()), read_only=True)
            rows = con.execute(
                """SELECT stable_id, json_extract_string(props_json, '$.name') AS name
                   FROM canonical_entities WHERE list_contains(labels, 'Fn')
                     AND (json_extract_string(props_json, '$.name') LIKE ?
                          OR json_extract_string(props_json, '$.qualifiedName') LIKE ?)
                   ORDER BY stable_id LIMIT 100""",
                [f"%{args.list_query}%", f"%{args.list_query}%"],
            ).fetchall()
            con.close()
            print(json.dumps([{"stableId": sid, "name": name} for sid, name in rows], ensure_ascii=False, indent=2))
            return 0
        process = extract_ts_process(catalog, args.function, args.name)
    encoded = json.dumps(process, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(encoded, encoding="utf-8")
        print(json.dumps(common_summary(process), ensure_ascii=False, indent=2))
    else:
        print(encoded)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
