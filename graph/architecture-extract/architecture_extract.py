#!/usr/bin/env python3
"""Canonical Architecture Graph v0 over language process projections.

Seven independent projections over the syntax/common-process graph:
  process, event, state, dependency, effect, contract, lifecycle.

The output is a derived, evidence-carrying graph, not a new source of truth.
Business-process composition is intentionally a separate later level.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

import duckdb

ROOT = Path(__file__).resolve().parents[2]
PROCESS_EXTRACT = ROOT / "graph" / "process-extract"
if str(PROCESS_EXTRACT) not in sys.path:
    sys.path.insert(0, str(PROCESS_EXTRACT))

from common_model import DEFAULT_TS_CATALOG, common_summary, extract_ts_process, swift_to_common  # noqa: E402
from extract import DEFAULT_CATALOG, extract_process  # noqa: E402
from refinement import DEFAULT_MAPPING, ProcessRepository, effect_closure, _language_mapping, _raw_target  # noqa: E402

SCHEMA = "graphKoda.canonicalArchitecture.v0"
EXTRACTOR_VERSION = "architecture-extract.v0"
VOCABULARY = ["process", "event", "state", "dependency", "effect", "contract", "lifecycle"]


def _arch_id(kind: str, language: str, raw: str) -> str:
    return f"arch:{kind}:{language}:{raw}"


def _read_root_metadata(catalog: Path, raw_id: str) -> dict[str, Any]:
    con = duckdb.connect(str(catalog.resolve()), read_only=True)
    try:
        row = con.execute(
            "SELECT labels, props_json FROM canonical_entities WHERE stable_id = ?", [raw_id]
        ).fetchone()
        props = _json(row[1]) if row else {}
        params = []
        rows = con.execute(
            """SELECT p.stable_id, p.props_json
               FROM canonical_relationships r
               JOIN canonical_entities p ON p.stable_id = r.to_id
               WHERE r.from_id = ? AND r.rel_type = 'HAS_PARAMETER'
                 AND list_contains(p.labels, 'Parameter')
               ORDER BY p.stable_id""",
            [raw_id],
        ).fetchall()
        for pid, pjson in rows:
            p = _json(pjson)
            params.append({
                "stableId": pid, "name": p.get("name") or p.get("label"),
                "typeText": p.get("typeText"), "typeBase": p.get("typeBase"),
                "index": p.get("index"),
            })
        return {"props": props, "parameters": params}
    finally:
        con.close()


def _json(value: str | None) -> dict[str, Any]:
    if not value:
        return {}
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _node(node_id: str, kind: str, subtype: str, label: str | None, evidence: list[str],
          confidence: str = "syntactic", extractor: str | None = None, **properties: Any) -> dict[str, Any]:
    return {
        "id": node_id,
        "kind": kind,
        "subtype": subtype,
        "label": label,
        "properties": {key: value for key, value in properties.items() if value is not None},
        "evidence": sorted(set(evidence)),
        "confidence": confidence,
        "extractor": extractor or f"{kind}.v0",
    }


def _edge(from_id: str, to_id: str, edge_type: str, evidence: list[str], *,
          confidence: str = "syntactic", extractor: str | None = None,
          **properties: Any) -> dict[str, Any]:
    return {
        "from": from_id, "to": to_id, "type": edge_type,
        "evidence": sorted(set(evidence)),
        "confidence": confidence,
        "extractor": extractor or f"{edge_type.lower()}.v0",
        "properties": {key: value for key, value in properties.items() if value is not None},
    }


def extract_architecture(
    process: dict[str, Any],
    *,
    root_metadata: dict[str, Any] | None = None,
    mapping: dict[str, Any] | None = None,
    repo: ProcessRepository | None = None,
) -> dict[str, Any]:
    language = process["language"]
    root_raw = process["root"].get("sourceId")
    if not root_raw:
        raise ValueError("common process root has no sourceId")
    root_label = process["root"].get("label") or root_raw
    process_id = _arch_id("process", language, root_raw)
    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []
    extractor_stats: dict[str, dict[str, int]] = {}
    root_metadata = root_metadata or {}
    root_props = root_metadata.get("props", {})
    params = root_metadata.get("parameters", [])

    # 1. Process projection: the selected technical execution unit.
    nodes.append(_node(
        process_id, "process", "technical_function", root_label, [root_raw],
        extractor="process.v0",
        qualifiedName=process["root"].get("label"),
        callableKind=root_props.get("callableKind") or root_props.get("syntaxKind"),
        path=process["root"].get("source", {}).get("path"),
        accessLevel=root_props.get("accessLevel"),
        origin="commonProcess.v1",
    ))
    extractor_stats["process"] = {"nodes": 1, "edges": 0}

    # 2. Event projection: root invocation event as the technical trigger.
    event_id = _arch_id("event", language, root_raw + ":invocation")
    nodes.append(_node(
        event_id, "event", "function_invocation", f"invoke {root_label}", [root_raw],
        extractor="event.v0", source="entry", triggerKind="call",
    ))
    edges.append(_edge(event_id, process_id, "TRIGGERS", [root_raw], extractor="event.v0"))
    extractor_stats["event"] = {"nodes": 1, "edges": 1}

    # 3. State projection: parameters + reads/writes attached to activities.
    state_ids: dict[str, str] = {}
    state_access: dict[str, dict[str, Any]] = {}
    for param in params:
        raw = param["stableId"]
        state_id = _arch_id("state", language, raw)
        state_ids[raw] = state_id
        state_access[state_id] = {
            "subtype": "parameter", "raw": raw, "label": param.get("name"),
            "evidence": {raw}, "accesses": set(), "activities": set(),
        }
        edges.append(_edge(process_id, state_id, "HAS_INPUT_STATE", [raw], extractor="state.v0"))
    for access in process.get("stateAccess", []):
        raw = access["targetId"].split(":", 1)[1] if ":" in access["targetId"] else access["targetId"]
        state_id = state_ids.get(raw) or _arch_id("state", language, raw)
        state_ids[raw] = state_id
        entry = state_access.setdefault(state_id, {
            "subtype": access.get("targetKind") or "unknown", "raw": raw,
            "label": access.get("targetName"), "evidence": set(), "accesses": set(), "activities": set(),
        })
        entry["evidence"].add(raw)
        entry["accesses"].add(access.get("access"))
        entry["activities"].add(access.get("activityId"))
    for state_id, item in state_access.items():
        nodes.append(_node(
            state_id, "state", item["subtype"], item.get("label"), sorted(item["evidence"]),
            extractor="state.v0", access=sorted(item["accesses"]) or None,
            activityIds=sorted(item["activities"]) or None,
        ))
        for access in sorted(item["accesses"]):
            edge_type = "WRITES_STATE" if access == "write" else "READS_STATE"
            evidence = [item["raw"]]
            edges.append(_edge(process_id, state_id, edge_type, evidence, extractor="state.v0"))
    extractor_stats["state"] = {"nodes": len(state_access), "edges": sum(1 for e in edges if e["extractor"] == "state.v0")}

    # 4. Dependency projection: every observed target call in the selected process.
    dependencies: dict[str, dict[str, Any]] = {}
    for call in process.get("calls", []):
        target_key = call.get("targetId") or call.get("targetName") or "?"
        raw = target_key.split(":", 1)[1] if ":" in target_key else target_key
        node_id = _arch_id("dependency", language, raw)
        entry = dependencies.setdefault(node_id, {
            "raw": raw, "name": call.get("targetName"), "kind": call.get("targetKind"),
            "path": call.get("targetPath"), "startLine": call.get("targetStartLine"),
            "relations": set(), "confidences": set(), "activities": set(),
        })
        for key in ("name", "kind", "path", "startLine"):
            if entry.get(key) is None and call.get({"name": "targetName"}.get(key, key)):
                entry[key] = call.get({"name": "targetName"}.get(key, key))
        entry["relations"].add(call.get("relation"))
        entry["confidences"].add(call.get("confidence"))
        entry["activities"].add(call.get("activityId"))
    for node_id, item in sorted(dependencies.items()):
        confidence_order = {"proved": 0, "syntactic": 1, "candidate": 2, "unknown": 3}
        best_conf = min(item["confidences"] - {None} or {"unknown"}, key=lambda c: confidence_order.get(c, 9))
        nodes.append(_node(
            node_id, "dependency", "call_target", item.get("name"), sorted(item["activities"]),
            confidence=best_conf, extractor="dependency.v0",
            targetId=item["raw"], targetKind=item.get("kind"), path=item.get("path"),
            startLine=item.get("startLine"), relations=sorted(x for x in item["relations"] if x),
        ))
        edges.append(_edge(
            process_id, node_id, "DEPENDS_ON", sorted(item["activities"]),
            confidence=best_conf, extractor="dependency.v0",
            relations=sorted(x for x in item["relations"] if x),
        ))
    extractor_stats["dependency"] = {"nodes": len(dependencies), "edges": len(dependencies)}

    # 5. Effect projection: explicit refinement classes over reachable call graph.
    effect_stats = {"nodes": 0, "edges": 0, "unmapped": []}
    if mapping is not None:
        repo = repo or ProcessRepository()
        atomic, ignored = _language_mapping(mapping, language)
        evidence_by_effect: dict[str, set[str]] = defaultdict(set)
        target_by_effect: dict[str, set[str]] = defaultdict(set)
        visited: set[tuple[str, str]] = set()

        def walk_effects(proc: dict[str, Any], depth: int = 0) -> None:
            raw_root = proc.get("root", {}).get("sourceId")
            if raw_root:
                if (language, raw_root) in visited:
                    return
                visited.add((language, raw_root))
            for call in proc.get("calls", []):
                name = call.get("targetName")
                if not name or name in ignored:
                    continue
                if name in atomic:
                    effect = atomic[name]
                    evidence_by_effect[effect].add(call.get("targetId") or call.get("activityId"))
                    target_by_effect[effect].add(name)
                    continue
                raw_target = _raw_target(call, language)
                if raw_target and depth < 3:
                    target_proc = repo.get(language, raw_target)
                    if target_proc is not None:
                        walk_effects(target_proc, depth + 1)

        walk_effects(process)
        for effect, evidence in sorted(evidence_by_effect.items()):
            effect_id = _arch_id("effect", language, effect)
            nodes.append(_node(
                effect_id, "effect", "semantic_effect", effect, sorted(evidence),
                confidence="hypothesis", extractor="effect.v0",
                targets=sorted(target_by_effect[effect]),
                description=(mapping.get("effects") or {}).get(effect),
            ))
            edges.append(_edge(
                process_id, effect_id, "HAS_EFFECT", sorted(evidence),
                confidence="hypothesis", extractor="effect.v0",
                targets=sorted(target_by_effect[effect]),
            ))
        effect_stats = {"nodes": len(evidence_by_effect), "edges": len(evidence_by_effect)}
    extractor_stats["effect"] = effect_stats

    # 6. Contract projection: declared signature/parameters/types; no invented postconditions.
    contract_id = _arch_id("contract", language, root_raw)
    signature = root_props.get("signature") or root_props.get("syntax") or process["root"].get("label")
    nodes.append(_node(
        contract_id, "contract", "declared_callable_contract", root_label, [root_raw],
        extractor="contract.v0",
        signature=(signature[:1000] if isinstance(signature, str) else signature),
        declaredReturnType=root_props.get("returnType") or root_props.get("declaredReturnType"),
        accessLevel=root_props.get("accessLevel"),
        isAsync=root_props.get("isAsync"), isThrowing=root_props.get("isThrowing"),
        parameters=params,
        contractStrength="signature-and-parameters-only",
    ))
    edges.append(_edge(process_id, contract_id, "GOVERNED_BY", [root_raw], extractor="contract.v0"))
    extractor_stats["contract"] = {"nodes": 1, "edges": 1}

    # 7. Lifecycle projection: observable callable phases in the CFG.
    phases: set[str] = set()
    if process.get("flow"):
        phases.add("entry")
    for node in process.get("nodes", []):
        if node["kind"] == "return":
            phases.add("return")
        elif node["kind"] == "throw":
            phases.add("throw")
        elif node["kind"] == "callback":
            phases.add("callback")
    if phases:
        lifecycle_id = _arch_id("lifecycle", language, root_raw + ":callable")
        nodes.append(_node(
            lifecycle_id, "lifecycle", "callable_invocation", f"{root_label} invocation lifecycle",
            [root_raw], extractor="lifecycle.v0",
            phases=sorted(phases), phaseEvidence="CFG entry/return/throw/callback nodes",
        ))
        edges.append(_edge(
            process_id, lifecycle_id, "HAS_LIFECYCLE", [root_raw], extractor="lifecycle.v0",
            phases=sorted(phases),
        ))
        extractor_stats["lifecycle"] = {"nodes": 1, "edges": 1, "phases": sorted(phases)}
    else:
        extractor_stats["lifecycle"] = {"nodes": 0, "edges": 0}

    # Sort deterministically and attach diagnostics.
    nodes.sort(key=lambda node: (node["kind"], node["id"]))
    edges.sort(key=lambda edge: (edge["from"], edge["type"], edge["to"]))
    diagnostics = {
        "vocabulary": VOCABULARY,
        "extractorVersion": EXTRACTOR_VERSION,
        "extractors": extractor_stats,
        "nodeCount": len(nodes),
        "edgeCount": len(edges),
        "nodesByKind": dict(sorted((k, sum(1 for n in nodes if n["kind"] == k)) for k in VOCABULARY)),
        "sourceProcessDiagnostics": process.get("diagnostics", {}),
        "warnings": ([] if mapping is not None else ["effect mapping not supplied: Effect nodes omitted"]),
    }
    return {
        "schema": SCHEMA,
        "language": language,
        "root": process.get("root"),
        "vocabulary": VOCABULARY,
        "nodes": nodes,
        "edges": edges,
        "diagnostics": diagnostics,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--language", choices=("swift", "typescript"), required=True)
    parser.add_argument("--function", help="Fn stableId")
    parser.add_argument("--name", help="Fn name / qualifiedName (swift only)")
    parser.add_argument("--mapping", type=Path, default=DEFAULT_MAPPING)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    mapping = json.loads(args.mapping.read_text(encoding="utf-8"))
    if args.language == "swift":
        process = swift_to_common(extract_process(Path(DEFAULT_CATALOG), args.function, args.name))
        catalog, raw = DEFAULT_CATALOG, process["root"]["sourceId"]
    else:
        process = extract_ts_process(Path(DEFAULT_TS_CATALOG), args.function, args.name)
        catalog, raw = DEFAULT_TS_CATALOG, process["root"]["sourceId"]
    arch = extract_architecture(
        process, root_metadata=_read_root_metadata(catalog, raw), mapping=mapping,
    )
    encoded = json.dumps(arch, ensure_ascii=False, indent=2) + "\n"
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(encoded, encoding="utf-8")
    print(json.dumps(arch["diagnostics"], ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
