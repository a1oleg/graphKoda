"""Link Loom UI processes to the Swift host implementations that register their calls.

Loom calls are bound to platform hosts by name through explicit registrations:
`libraries.implementAction("aboutFeature.accept") { ... }` in Swift. That
registration literal is the authoritative host binding — not heuristic name
similarity. This module scans the macOS evidence graph for those registrations
and attaches the host function stable id to matching Loom call steps.
"""
from __future__ import annotations

import json
import re
from collections import Counter, defaultdict
from typing import Any

import duckdb

REGISTERED_CALL_NAMES = ("implementAction", "implementAsync", "implementSource", "implementPure")

_LITERAL_REGISTRATION = {
    "implementAction": "action",
    "implementAsync": "async",
    "implementSource": "source",
    "implementPure": "pure",
}
_STRING_LITERAL = r'"((?:[^"\\]|\\.)*)"'
_CALL_RE = re.compile(
    r"implement(?:Action|Async|Source|Pure)\s*\(\s*" + _STRING_LITERAL + r"\s*\)"
)


def _decode_literal(escaped: str) -> str:
    try:
        return json.loads('"' + escaped + '"')
    except Exception:
        return escaped.replace('\\"', '"')


def load_swift_registrations(catalog_path: str) -> tuple[dict[str, list[dict[str, Any]]], dict[str, Any]]:
    """Return registrations keyed by Loom-facing function name."""
    con = duckdb.connect(catalog_path, read_only=True)
    registrations: dict[str, list[dict[str, Any]]] = defaultdict(list)
    diagnostics = {"registrationCalls": 0, "literalRegistrations": 0, "dynamicOrUnparsedRegistrations": 0}
    try:
        rows = con.execute(
            """
            SELECT stable_id, props_json
            FROM canonical_entities
            WHERE list_contains(labels, 'Call')
              AND json_extract_string(props_json, '$.name') IN ('implementAction', 'implementAsync', 'implementSource', 'implementPure')
            """
        ).fetchall()
        diagnostics["registrationCalls"] = len(rows)
        fn_cache: dict[str, dict[str, Any] | None] = {}
        for stable_id, props_raw in rows:
            props = json.loads(props_raw)
            kind = _LITERAL_REGISTRATION.get(props.get("name"), "unknown")
            syntax = props.get("syntax") or ""
            match = _CALL_RE.search(syntax)
            if not match:
                diagnostics["dynamicOrUnparsedRegistrations"] += 1
                continue
            target = _decode_literal(match.group(1))
            diagnostics["literalRegistrations"] += 1
            parent_id = props.get("parentFnStableId")
            closure_id = props.get("enclosingClosureStableId")
            host: dict[str, Any] = {}
            if parent_id:
                if parent_id not in fn_cache:
                    fn_row = con.execute(
                        "SELECT props_json FROM canonical_entities WHERE stable_id = ? AND list_contains(labels, 'Fn')",
                        [parent_id],
                    ).fetchone()
                    if fn_row:
                        fn_props = json.loads(fn_row[0])
                        fn_cache[parent_id] = {
                            "stableId": parent_id,
                            "name": fn_props.get("name"),
                            "qualifiedName": fn_props.get("qualifiedName") or fn_props.get("name"),
                            "file": fn_props.get("repoRelativePath") or fn_props.get("repo_relative_path"),
                            "startLine": fn_props.get("startLine"),
                            "ownerType": fn_props.get("ownerType"),
                        }
                    else:
                        fn_cache[parent_id] = None
                host = fn_cache[parent_id] or {}
            if not host and closure_id:
                host = {
                    "stableId": closure_id,
                    "name": None,
                    "qualifiedName": None,
                    "file": props.get("repoRelativePath"),
                    "ownerType": None,
                }
            registrations[target].append({
                "target": target,
                "registrationKind": kind,
                "registrationStableId": stable_id,
                "registrationFile": props.get("repoRelativePath"),
                "registrationLine": props.get("startLine"),
                "hostFunctionStableId": host.get("stableId"),
                "hostFunctionName": host.get("qualifiedName") or host.get("name"),
                "hostFile": host.get("file"),
            })
    finally:
        con.close()
    for target, items in registrations.items():
        # Stable deterministic ordering: exact file/line/site.
        items.sort(key=lambda item: (item.get("registrationFile") or "", item.get("registrationLine") or 0, item.get("registrationStableId") or ""))
        # Deduplicate the same registration site (a single call expression with
        # multiple trailing closure occurrences in some extractor modes).
        dedup = []
        seen = set()
        for item in items:
            key = (item["registrationStableId"], item["registrationKind"], item["target"])
            if key in seen:
                continue
            seen.add(key)
            dedup.append(item)
        registrations[target] = dedup
    return dict(registrations), diagnostics


def link_loom_model(loom: dict[str, Any], catalog_path: str) -> dict[str, Any]:
    """Return a copy of the Loom model with hostBinding records attached to call steps."""
    registry, diagnostics = load_swift_registrations(catalog_path)
    linked_steps = 0
    unlinked_steps = 0
    linked_processes = 0
    unlinked_targets: Counter[str] = Counter()
    linked_targets: Counter[str] = Counter()
    bound_by_kind: Counter[str] = Counter()
    calls_by_style: dict[str, Counter[str]] = defaultdict(Counter)
    updated_processes: list[dict[str, Any]] = []
    for process in loom["processes"]:
        new_process = dict(process)
        new_steps: list[dict[str, Any]] = []
        process_has_link = False
        for step in process["steps"]:
            new_step = dict(step)
            if step.get("kind") == "call":
                target = step.get("target") or ""
                style = step.get("callStyle") or "unknown"
                bindings = registry.get(target) or []
                if bindings:
                    process_has_link = True
                    linked_steps += 1
                    linked_targets[target] += 1
                    calls_by_style[style]["linked"] += 1
                    for binding in bindings:
                        bound_by_kind[binding["registrationKind"]] += 1
                    # One call can have multiple registered hosts (overloads/platform hooks);
                    # keep them all explicit instead of choosing by name heuristics.
                    new_step["hostBinding"] = {
                        "status": "linked",
                        "via": ["swift-registration"],
                        "targets": bindings,
                    }
                else:
                    unlinked_steps += 1
                    unlinked_targets[target] += 1
                    calls_by_style[style]["unlinked"] += 1
                    new_step["hostBinding"] = {"status": "unlinked", "via": [], "targets": []}
            new_steps.append(new_step)
        if process_has_link:
            linked_processes += 1
        new_process["steps"] = new_steps
        updated_processes.append(new_process)
    counts = {
        "loomCallSteps": linked_steps + unlinked_steps,
        "linkedCallSteps": linked_steps,
        "unlinkedCallSteps": unlinked_steps,
        "linkedProcesses": linked_processes,
        "processes": len(updated_processes),
        "registeredTargets": len(registry),
        "linkedUniqueTargets": len(linked_targets),
        "unlinkedUniqueTargets": len(unlinked_targets),
        "bindingsByRegistrationKind": dict(sorted(bound_by_kind.items())),
        "callStepsByStyle": {
            style: dict(sorted(counts.items())) for style, counts in sorted(calls_by_style.items())
        },
    }
    return {
        "schema": "graphKoda.loomHostModel.v0",
        "source": {"loomModelSchema": loom.get("schema"), "catalog": catalog_path},
        "registrationDiagnostics": diagnostics,
        "counts": counts,
        "topLinkedTargets": linked_targets.most_common(40),
        "topUnlinkedTargets": unlinked_targets.most_common(60),
        "registry": registry,
        "processes": updated_processes,
    }
