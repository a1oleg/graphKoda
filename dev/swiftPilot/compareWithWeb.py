#!/usr/bin/env python3
"""Project the existing TS updateUser slice and compare it with the Swift thin pilot.

The web side is read-only: it reads the existing canonical DuckDB/Parquet catalog.
Nothing is written to the existing DuckDB file or to Neo4j.

Both sides are normalized to the same tiny vocabulary used by thinSliceSwift.mjs:
Function, Parameter, Call, Branch, Loop; HAS_PARAMETER, ENCLOSED_BY, CALLS.
"""
from __future__ import annotations

import argparse
from collections import Counter, deque
from datetime import datetime, timezone
from pathlib import Path
import json
import os

import duckdb


SCRIPT_DIR = Path(__file__).resolve().parent
GRAPH_KODA_ROOT = SCRIPT_DIR.parent.parent
DEFAULT_WEB_ROOT = "src/global/reducers/users.ts:65:7:81:1"
CONTROL_LABELS = ("Call", "Branch", "Loop")


def data_root() -> Path:
    override = os.environ.get("graphKoda_DATA_ROOT")
    if override:
        return Path(override).resolve()
    config_path = Path(os.environ.get("graphKoda_PROJECT_CONFIG", GRAPH_KODA_ROOT / "graphKoda.local.json"))
    if config_path.exists():
        config = json.loads(config_path.read_text(encoding="utf-8-sig"))
        if config.get("dataRoot"):
            candidate = Path(config["dataRoot"])
            return candidate if candidate.is_absolute() else (GRAPH_KODA_ROOT / candidate).resolve()
    return (GRAPH_KODA_ROOT / ".graphKoda-data").resolve()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--swift-json", type=Path, default=SCRIPT_DIR / "out" / "update-peers-thin.json")
    parser.add_argument("--web-db", type=Path, default=data_root() / "cache" / "function-flow.duckdb")
    parser.add_argument("--web-root", default=DEFAULT_WEB_ROOT)
    parser.add_argument("--web-depth", type=int, default=1)
    parser.add_argument("--out-dir", type=Path, default=SCRIPT_DIR / "out")
    return parser.parse_args()


class WebCatalog:
    def __init__(self, database: Path):
        self.database = database.resolve()
        if not self.database.exists():
            raise FileNotFoundError(self.database)
        # read_only guarantees that the existing Telegram web catalog is not mutated.
        self.con = duckdb.connect(str(self.database), read_only=True)
        self._file_entities: dict[str, list[dict]] = {}
        self._call_targets: dict[str, list[str]] = {}
        self._entity: dict[str, dict] = {}
        self._params: dict[str, list[str]] = {}
        self.provenance: dict = {}
        try:
            row = self.con.execute("SELECT metadata_json FROM extraction_provenance LIMIT 1").fetchone()
            if row:
                self.provenance = json.loads(row[0])
        except duckdb.CatalogException:
            pass

    def close(self) -> None:
        self.con.close()

    def entity(self, stable_id: str) -> dict:
        if stable_id not in self._entity:
            row = self.con.execute(
                "SELECT stable_id, labels, props_json FROM canonical_entities WHERE stable_id = ?",
                [stable_id],
            ).fetchone()
            if row is None:
                raise KeyError(f"Canonical entity not found: {stable_id}")
            labels, props = row[1], json.loads(row[2])
            self._entity[stable_id] = {
                "id": stable_id,
                "labels": list(labels),
                "props": props,
            }
        return self._entity[stable_id]

    def controls_in_file(self, file: str) -> list[dict]:
        if file not in self._file_entities:
            rows = self.con.execute(
                """
                SELECT stable_id, labels, props_json
                FROM canonical_entities
                WHERE json_extract_string(props_json, '$.repoRelativePath') = ?
                  AND (list_contains(labels, 'Call')
                       OR list_contains(labels, 'Branch')
                       OR list_contains(labels, 'Loop'))
                """,
                [file],
            ).fetchall()
            entities: list[dict] = []
            for stable_id, labels, props_json in rows:
                props = json.loads(props_json)
                if props.get("startLine") is None or props.get("endLine") is None:
                    continue
                labels = list(labels)
                entities.append({
                    "id": stable_id,
                    "labels": labels,
                    "props": props,
                    "kind": "Call" if "Call" in labels else ("Branch" if "Branch" in labels else "Loop"),
                })
            self._file_entities[file] = entities
        return self._file_entities[file]

    def call_targets(self, call_id: str) -> list[str]:
        if call_id not in self._call_targets:
            rows = self.con.execute(
                """
                SELECT DISTINCT r.to_id
                FROM canonical_relationships r
                JOIN canonical_entities t ON t.stable_id = r.to_id
                WHERE r.from_id = ? AND r.rel_type = 'CALLS' AND list_contains(t.labels, 'Fn')
                ORDER BY r.to_id
                """,
                [call_id],
            ).fetchall()
            self._call_targets[call_id] = [row[0] for row in rows]
        return self._call_targets[call_id]

    def params(self, fn_id: str) -> list[str]:
        if fn_id not in self._params:
            rows = self.con.execute(
                """
                SELECT r.to_id
                FROM canonical_relationships r
                JOIN canonical_entities p ON p.stable_id = r.to_id
                WHERE r.from_id = ? AND r.rel_type = 'HAS_PARAMETER'
                  AND list_contains(p.labels, 'Parameter')
                """,
                [fn_id],
            ).fetchall()
            # Deterministic source order; canonical parameter IDs carry coordinates.
            self._params[fn_id] = sorted(row[0] for row in rows)
        return self._params[fn_id]

    def controls_within(self, fn_props: dict) -> list[dict]:
        file = fn_props["repoRelativePath"]
        start, end = fn_props["startLine"], fn_props["endLine"]
        return [
            entity for entity in self.controls_in_file(file)
            if entity["props"]["startLine"] >= start and entity["props"]["endLine"] <= end
        ]


def project_web_slice(catalog: WebCatalog, root_id: str, depth: int) -> tuple[dict, dict]:
    root_entity = catalog.entity(root_id)
    if "Fn" not in root_entity["labels"]:
        raise ValueError(f"web-root is not a Fn node: {root_id}")

    selected: dict[str, dict] = {root_id: {"depth": 0}}
    queue: deque[str] = deque([root_id])
    while queue:
        current = queue.popleft()
        current_depth = selected[current]["depth"]
        if current_depth >= depth:
            continue
        current_entity = catalog.entity(current)
        for control in catalog.controls_within(current_entity["props"]):
            if control["kind"] != "Call":
                continue
            for target in catalog.call_targets(control["id"]):
                target_entity = catalog.entity(target)
                if "Fn" not in target_entity["labels"] or target in selected:
                    continue
                selected[target] = {"depth": current_depth + 1}
                queue.append(target)

    # Compute facts for selected functions. A control node is attributed to the
    # selected function whose source range contains it. The updateUser slice has
    # no nested named functions, so ownership is unambiguous.
    facts: dict[str, dict] = {}
    owner_by_control: dict[str, str] = {}
    params_by_fn: dict[str, list[str]] = {}
    for fn_id in selected:
        fn_props = catalog.entity(fn_id)["props"]
        controls = catalog.controls_within(fn_props)
        for control in controls:
            owner_by_control.setdefault(control["id"], fn_id)
        params_by_fn[fn_id] = catalog.params(fn_id)

    nodes: dict[str, dict] = {}
    relationships: dict[str, dict] = {}
    for fn_id, info in selected.items():
        entity = catalog.entity(fn_id)
        props = entity["props"]
        nodes[fn_id] = {
            "id": fn_id, "kind": "Function", "name": props.get("name"),
            "labels": entity["labels"], "container": None,
            "startLine": props.get("startLine"), "endLine": props.get("endLine"),
            "depth": info["depth"],
        }
        for param_id in params_by_fn[fn_id]:
            param_entity = catalog.entity(param_id)
            param_props = param_entity["props"]
            nodes.setdefault(param_id, {
                "id": param_id, "kind": "Parameter", "name": param_props.get("name"),
                "labels": param_entity["labels"],
            })
            rel_type = "HAS_PARAMETER"
            sig = f"{rel_type}:{fn_id}->{param_id}"
            relationships[sig] = {"signature": sig, "type": rel_type, "from": fn_id, "to": param_id}
    for control_id, fn_id in owner_by_control.items():
        entity = catalog.entity(control_id)
        props = entity["props"]
        controls = catalog.controls_within(catalog.entity(fn_id)["props"])
        control = next(item for item in controls if item["id"] == control_id)
        kind = control["kind"]
        nodes[control_id] = {
            "id": control_id, "kind": kind, "name": props.get("name"),
            "labels": entity["labels"],
            "startLine": props.get("startLine"), "endLine": props.get("endLine"),
            "ownerFnId": fn_id,
        }
        rel_type = "ENCLOSED_BY"
        sig = f"{rel_type}:{control_id}->{fn_id}"
        relationships[sig] = {"signature": sig, "type": rel_type, "from": control_id, "to": fn_id}
        if kind == "Call":
            targets = catalog.call_targets(control_id)
            for target in targets:
                if target in selected:
                    sig = f"CALLS:{control_id}->{target}"
                    relationships[sig] = {"signature": sig, "type": "CALLS", "from": control_id, "to": target}

    # Resolution statistics cover all selected functions and all their Call nodes.
    resolution = Counter()
    resolution_reasons: Counter[str] = Counter()
    unresolved_names: Counter[str] = Counter()
    call_targets_in_slice = 0
    call_targets_outside_slice = 0
    for control_id, fn_id in owner_by_control.items():
        control = next(item for item in catalog.controls_within(catalog.entity(fn_id)["props"]) if item["id"] == control_id)
        if control["kind"] != "Call":
            continue
        targets = catalog.call_targets(control_id)
        if not targets:
            resolution["unresolved"] += 1
            resolution_reasons["no-canonical-CALLS-edge"] += 1
            unresolved_names[control["props"].get("name") or "<unknown>"] += 1
        elif len(targets) == 1:
            resolution["resolved"] += 1
            if any(target in selected for target in targets):
                call_targets_in_slice += 1
            else:
                call_targets_outside_slice += 1
        else:
            resolution["ambiguous"] += 1
            if any(target in selected for target in targets):
                call_targets_in_slice += 1
            else:
                call_targets_outside_slice += 1

    nodes_by_kind = Counter(node["kind"] for node in nodes.values())
    relationships_by_type = Counter(edge["type"] for edge in relationships.values())
    functions = []
    for fn_id, info in selected.items():
        entity = catalog.entity(fn_id)
        props = entity["props"]
        own_controls = [control for control in catalog.controls_within(props) if owner_by_control.get(control["id"]) == fn_id]
        own_calls = [control for control in own_controls if control["kind"] == "Call"]
        functions.append({
            "id": fn_id, "name": props.get("name"), "container": None,
            "file": props.get("repoRelativePath"),
            "startLine": props.get("startLine"), "endLine": props.get("endLine"),
            "depth": info["depth"], "params": len(params_by_fn[fn_id]),
            "calls": len(own_calls),
            "resolvedCalls": sum(1 for control in own_calls if catalog.call_targets(control["id"])),
            "branches": sum(1 for control in own_controls if control["kind"] == "Branch"),
            "loops": sum(1 for control in own_controls if control["kind"] == "Loop"),
        })
    functions.sort(key=lambda item: (item["depth"], item["file"], item["startLine"]))

    nodes_sorted = [nodes[key] for key in sorted(nodes)]
    relationships_sorted = [relationships[key] for key in sorted(relationships)]
    root_props = catalog.entity(root_id)["props"]
    web_slice = {
        "schema": "graphKoda.thinSlice.v0",
        "language": "typescript",
        "source": "existing canonical DuckDB/Parquet catalog (projection, read-only)",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "provenance": catalog.provenance,
        "entry": {
            "id": root_id, "name": root_props.get("name"),
            "file": root_props.get("repoRelativePath"),
            "startLine": root_props.get("startLine"), "endLine": root_props.get("endLine"),
        },
        "nodes": nodes_sorted,
        "relationships": relationships_sorted,
        "stats": {
            "nodesByKind": dict(sorted(nodes_by_kind.items())),
            "relationshipsByType": dict(sorted(relationships_by_type.items())),
            "resolution": {
                "resolved": resolution["resolved"], "ambiguous": resolution["ambiguous"],
                "unresolved": resolution["unresolved"],
            },
            "resolutionReasons": dict(sorted(resolution_reasons.items())),
            "unresolvedCallNames": dict(sorted(unresolved_names.items())),
            "callTargetsInSlice": call_targets_in_slice,
            "callTargetsOutsideSlice": call_targets_outside_slice,
            "functions": functions,
            "options": {"calleeDepth": depth},
        },
        "caveats": [
            "Projection of the existing canonical graph, not a fresh TypeScript extraction.",
            "Control nodes are attributed by source range containment because canonical ENCLOSED_BY is not uniform for Branch nodes.",
            "Resolution statistics count any canonical CALLS edge to an Fn node; absence of such an edge is reported as unresolved.",
        ],
    }
    summary = web_slice["stats"]
    return web_slice, summary


def normalize_swift(swift: dict) -> dict:
    nodes = []
    for node in swift["nodes"]:
        props = node["props"]
        nodes.append({
            "id": node["id"], "kind": props["thinKind"], "name": props.get("name"),
            "labels": node["labels"],
        })
    relationships = [
        {"signature": edge["signature"], "type": edge["type"], "from": edge["from"], "to": edge["to"]}
        for edge in swift["relationships"]
    ]
    return {"nodes": nodes, "relationships": relationships, "stats": swift["stats"]}


def rate(part: int, total: int) -> float | None:
    return round(part / total, 4) if total else None


def main() -> None:
    args = parse_args()
    swift_path = args.swift_json.resolve()
    swift = json.loads(swift_path.read_text(encoding="utf-8"))
    if swift.get("schema") != "graphKoda.thinSlice.v0":
        raise ValueError(f"Unsupported Swift slice schema: {swift.get('schema')}")
    catalog = WebCatalog(args.web_db)
    try:
        web, web_stats = project_web_slice(catalog, args.web_root, args.web_depth)
    finally:
        catalog.close()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    web_path = args.out_dir / "update-user-web-slice.json"
    web_path.write_text(json.dumps(web, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    swift_normalized = normalize_swift(swift)
    swift_stats = swift_normalized["stats"]
    web_kinds = set(web_stats["nodesByKind"])
    swift_kinds = set(swift_stats["nodesByKind"])
    web_edges = set(web_stats["relationshipsByType"])
    swift_edges = set(swift_stats["relationshipsByType"])
    common_kinds = sorted(web_kinds & swift_kinds)
    common_edges = sorted(web_edges & swift_edges)
    union_kinds = web_kinds | swift_kinds
    union_edges = web_edges | swift_edges

    web_resolution = web_stats["resolution"]
    swift_resolution = swift_stats["resolution"]
    web_total_calls = sum(web_resolution.values())
    swift_total_calls = sum(swift_resolution.values())
    unresolved_swift_names = Counter()
    for node in swift["nodes"]:
        props = node["props"]
        if props.get("thinKind") == "Call" and props.get("resolutionStatus") != "resolved":
            unresolved_swift_names[props.get("name") or "<unknown>"] += 1

    comparison = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "inputs": {
            "webDatabase": str(args.web_db.resolve()),
            "swiftSlice": str(swift_path),
            "webRootStableId": args.web_root,
            "swiftRootStableId": swift["entry"]["id"],
            "webDepth": args.web_depth,
            "swiftDepth": swift["stats"]["options"]["calleeDepth"],
        },
        "sources": {
            "web": {
                "sourceRevision": web.get("provenance", {}).get("source_revision"),
                "extractorCommit": web.get("provenance", {}).get("extractor_commit"),
                "nodes": len(web["nodes"]), "relationships": len(web["relationships"]),
                "functions": len(web_stats["functions"]),
            },
            "swift": {
                "sourceRevision": swift["provenance"]["sourceRevision"],
                "rootRevision": swift["provenance"]["rootRevision"],
                "nodes": len(swift["nodes"]), "relationships": len(swift["relationships"]),
                "functions": len(swift_stats["functions"]),
            },
        },
        "model": {
            "nodeKinds": {
                "web": web_stats["nodesByKind"], "swift": swift_stats["nodesByKind"],
                "commonPresent": common_kinds,
                "webOnlyPresent": sorted(web_kinds - swift_kinds),
                "swiftOnlyPresent": sorted(swift_kinds - web_kinds),
                "kindJaccard": round(len(common_kinds) / len(union_kinds), 4) if union_kinds else None,
            },
            "relationshipTypes": {
                "web": web_stats["relationshipsByType"], "swift": swift_stats["relationshipsByType"],
                "common": common_edges,
                "webOnly": sorted(web_edges - swift_edges),
                "swiftOnly": sorted(swift_edges - web_edges),
                "typeJaccard": round(len(common_edges) / len(union_edges), 4) if union_edges else None,
            },
        },
        "callResolution": {
            "web": {
                **web_resolution, "total": web_total_calls,
                "resolvedRate": rate(web_resolution["resolved"], web_total_calls),
                "unresolvedNames": web_stats["unresolvedCallNames"],
            },
            "swift": {
                **swift_resolution, "total": swift_total_calls,
                "resolvedRate": rate(swift_resolution["resolved"], swift_total_calls),
                "resolutionReasons": swift_stats["resolutionReasons"],
                "unresolvedNamesTop": dict(unresolved_swift_names.most_common(20)),
            },
        },
        "functions": {
            "web": web_stats["functions"],
            "swift": swift_stats["functions"],
        },
        "interpretation": [
            "Both thin slices use the same four core node kinds present here and the same three relationship types.",
            "Swift emits Loop nodes for explicit for/while syntax; the web updateUser slice delegates iteration to Array.forEach/filter so its canonical Loop count is zero. Loop exists in the wider canonical vocabulary.",
            "Raw node/branch counts are not directly comparable across languages because split into functions and syntactic idiom differ.",
            "Canonical web call resolution is type-aware. The Swift pilot is syntax/name/argument-label based, so most member calls on domain instances remain unresolved; its resolution rate is a prototype limitation, not a property of the model.",
            "The web updateUser reducer is one function; the closest macOS behavior is spread across updatePeers, TelegramUser.merge, updatePeersCustom, updatePeerPresences and small helpers.",
        ],
    }
    comparison_path = args.out_dir / "update-peers-comparison.json"
    comparison_path.write_text(json.dumps(comparison, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(json.dumps({
        "ok": True,
        "webSlice": str(web_path),
        "comparison": str(comparison_path),
        "web": {
            "functions": len(web_stats["functions"]),
            "nodeKinds": web_stats["nodesByKind"],
            "relationshipTypes": web_stats["relationshipsByType"],
            "resolution": {**web_resolution, "total": web_total_calls},
        },
        "swift": {
            "functions": len(swift_stats["functions"]),
            "nodeKinds": swift_stats["nodesByKind"],
            "relationshipTypes": swift_stats["relationshipsByType"],
            "resolution": {**swift_resolution, "total": swift_total_calls},
        },
        "model": comparison["model"],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
