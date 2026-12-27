#!/usr/bin/env python3
"""Effect refinement + effect-level comparison over common processes.

Refinements map concrete call-target names to shared semantic effect classes.
They are explicit, versioned hypotheses (see refinements/update-v1.json), not
compiler proofs. The comparator reports:
- reachable effect closure across a call graph;
- effects produced by the abstract test runner;
- shared / language-only effects and counterexamples.
"""
from __future__ import annotations

import argparse
import json
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any

from common_model import DEFAULT_TS_CATALOG, extract_ts_process, swift_to_common
from extract import DEFAULT_CATALOG, extract_process
from interpreter import DEFAULT_TESTS, _histogram_similarity, _jaccard, _trace_similarity, execute

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MAPPING = ROOT / "graph" / "process-extract" / "refinements" / "update-v1.json"
SCHEMA = "graphKoda.effectComparison.v1"
SWIFT_UPDATE_PEERS = "submodules/telegram-ios/submodules/TelegramCore/Sources/UpdatePeers.swift:142:0:222:1"
TS_UPDATE_USER = "src/global/reducers/users.ts:65:7:81:1"


class ProcessRepository:
    def __init__(self, swift_catalog: Path = DEFAULT_CATALOG, ts_catalog: Path = DEFAULT_TS_CATALOG):
        self.swift_catalog = swift_catalog.resolve()
        self.ts_catalog = ts_catalog.resolve()
        self._cache: dict[tuple[str, str], dict[str, Any] | None] = {}

    def get(self, language: str, stable_id: str) -> dict[str, Any] | None:
        key = (language, stable_id)
        if key in self._cache:
            return self._cache[key]
        try:
            if language == "swift":
                process = swift_to_common(extract_process(self.swift_catalog, function_id=stable_id))
            elif language == "typescript":
                process = extract_ts_process(self.ts_catalog, function_id=stable_id)
            else:
                process = None
        except LookupError:
            process = None
        self._cache[key] = process
        return process


def _raw_target(call: dict[str, Any], language: str) -> str | None:
    prefix = f"{language}:"
    target = call.get("targetId") or ""
    return target[len(prefix):] if target.startswith(prefix) else None


def _language_mapping(mapping: dict[str, Any], language: str) -> tuple[dict[str, str], set[str]]:
    spec = (mapping.get("languages") or {}).get(language, {})
    return dict(spec.get("atomic") or {}), set(spec.get("ignored") or [])


def effect_closure(
    process: dict[str, Any],
    repo: ProcessRepository,
    mapping: dict[str, Any],
    max_depth: int = 3,
    _seen: set[tuple[str, str]] | None = None,
    _depth: int = 0,
) -> dict[str, Any]:
    """Collect semantic effects reachable from a common process (call graph closure)."""
    language = process["language"]
    atomic, ignored = _language_mapping(mapping, language)
    seen = _seen if _seen is not None else set()
    root_raw = process.get("root", {}).get("sourceId")
    if root_raw:
        seen = set(seen)
        seen.add((language, root_raw))
    effects: set[str] = set()
    by_effect: dict[str, set[str]] = defaultdict(set)
    unmapped: set[str] = set()
    expanded: set[str] = set()
    for call in process.get("calls", []):
        name = call.get("targetName")
        if not name:
            continue
        if name in ignored:
            continue
        if name in atomic:
            effect = atomic[name]
            effects.add(effect)
            by_effect[effect].add(name)
            continue
        raw_target = _raw_target(call, language)
        if raw_target and _depth < max_depth and (language, raw_target) not in seen:
            target_process = repo.get(language, raw_target)
            if target_process is not None:
                expanded.add(raw_target)
                sub = effect_closure(target_process, repo, mapping, max_depth, seen, _depth + 1)
                effects |= set(sub["effects"])
                for effect, names in sub["byEffect"].items():
                    by_effect[effect] |= set(names)
                unmapped |= set(sub["unmapped"])
                expanded |= set(sub["expanded"])
                continue
        unmapped.add(name)
    return {
        "effects": sorted(effects),
        "byEffect": {key: sorted(names) for key, names in sorted(by_effect.items())},
        "unmapped": sorted(unmapped),
        "expanded": sorted(expanded),
    }


def execute_effect_trace(
    process: dict[str, Any],
    test_case: dict[str, Any],
    repo: ProcessRepository,
    mapping: dict[str, Any],
    max_depth: int = 1,
    _stack: set[tuple[str, str]] | None = None,
    _depth: int = 0,
) -> dict[str, Any]:
    """Run the abstract interpreter, folding visited target calls into effect classes."""
    language = process["language"]
    atomic, ignored = _language_mapping(mapping, language)
    run = execute(process, test_case)
    node_sequence = run.get("nodeSequence", [])
    calls_by_activity: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for call in process.get("calls", []):
        calls_by_activity[call["activityId"]].append(call)
        if call.get("parentActivityId"):
            calls_by_activity[call["parentActivityId"]].append(call)
    stack = set(_stack or set())
    root_raw = process.get("root", {}).get("sourceId")
    if root_raw:
        stack.add((language, root_raw))
    effects: list[str] = []
    unmapped: list[str] = []
    expanded: list[str] = []
    seen_call_keys: set[tuple[str, str, str]] = set()
    for node_id in node_sequence:
        for call in calls_by_activity.get(node_id, []):
            name = call.get("targetName")
            if not name:
                continue
            dedupe_key = (node_id, name, call.get("relation") or "")
            if dedupe_key in seen_call_keys:
                continue
            seen_call_keys.add(dedupe_key)
            if name in ignored:
                continue
            if name in atomic:
                effects.append(atomic[name])
                continue
            raw_target = _raw_target(call, language)
            if raw_target and _depth < max_depth and (language, raw_target) not in stack:
                target_process = repo.get(language, raw_target)
                if target_process is not None:
                    expanded.append(raw_target)
                    sub = execute_effect_trace(target_process, test_case, repo, mapping, max_depth, stack, _depth + 1)
                    effects.extend(sub["effects"])
                    unmapped.extend(sub["unmapped"])
                    expanded.extend(sub["expanded"])
                    continue
            unmapped.append(name)
    return {
        "status": run["status"],
        "effects": effects,
        "effectSet": sorted(set(effects)),
        "expanded": sorted(set(expanded)),
        "unmapped": sorted(set(unmapped)),
        "abstractTrace": run["abstractTrace"],
        "steps": run["steps"],
        "coverage": run["coverage"],
    }


def compare_effect_level(
    left: dict[str, Any],
    right: dict[str, Any],
    mapping: dict[str, Any],
    test_cases: list[dict[str, Any]] | None = None,
    repo: ProcessRepository | None = None,
) -> dict[str, Any]:
    repo = repo or ProcessRepository()
    left_closure = effect_closure(left, repo, mapping)
    right_closure = effect_closure(right, repo, mapping)
    lset, rset = set(left_closure["effects"]), set(right_closure["effects"])
    tests = test_cases or DEFAULT_TESTS
    rows = []
    for test_case in tests:
        lrun = execute_effect_trace(left, test_case, repo, mapping)
        rrun = execute_effect_trace(right, test_case, repo, mapping)
        rows.append({
            "testCase": test_case,
            "left": lrun,
            "right": rrun,
            "effectSetEqual": lrun["effectSet"] == rrun["effectSet"],
            "effectSetJaccard": _jaccard(set(lrun["effectSet"]), set(rrun["effectSet"])),
            "effectTraceSimilarity": _trace_similarity(lrun["effects"], rrun["effects"]),
            "effectHistogramSimilarity": _histogram_similarity(lrun["effects"], rrun["effects"]),
            "leftOnly": sorted(set(lrun["effectSet"]) - set(rrun["effectSet"])),
            "rightOnly": sorted(set(rrun["effectSet"]) - set(lrun["effectSet"])),
        })
    return {
        "schema": SCHEMA,
        "refinementId": mapping.get("id"),
        "left": {"language": left.get("language"), "root": left.get("root", {}).get("label")},
        "right": {"language": right.get("language"), "root": right.get("root", {}).get("label")},
        "effectClosure": {
            "left": left_closure,
            "right": right_closure,
            "shared": sorted(lset & rset),
            "leftOnly": sorted(lset - rset),
            "rightOnly": sorted(rset - lset),
            "jaccard": _jaccard(lset, rset),
        },
        "tests": rows,
        "summary": {
            "testCount": len(rows),
            "effectSetEqualCount": sum(1 for row in rows if row["effectSetEqual"]),
            "meanEffectSetJaccard": round(sum(row["effectSetJaccard"] for row in rows) / max(1, len(rows)), 6),
            "meanEffectTraceSimilarity": round(sum(row["effectTraceSimilarity"] for row in rows) / max(1, len(rows)), 6),
            "meanEffectHistogramSimilarity": round(sum(row["effectHistogramSimilarity"] for row in rows) / max(1, len(rows)), 6),
        },
        "interpretation": "Explicit semantic effect classes over graph-derived call targets + branch-policy runs; a hypothesis-level comparison, not a proof of business equivalence.",
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mapping", type=Path, default=DEFAULT_MAPPING)
    parser.add_argument("--swift-function", default=SWIFT_UPDATE_PEERS)
    parser.add_argument("--ts-function", default=TS_UPDATE_USER)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args(argv)
    mapping = json.loads(args.mapping.read_text(encoding="utf-8"))
    repo = ProcessRepository()
    left = repo.get("swift", args.swift_function)
    right = repo.get("typescript", args.ts_function)
    if left is None or right is None:
        raise SystemExit("Swift or TS root not found")
    report = compare_effect_level(left, right, mapping, repo=repo)
    encoded = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(encoded, encoding="utf-8")
        print(json.dumps({
            "effectClosure": {
                "shared": report["effectClosure"]["shared"],
                "leftOnly": report["effectClosure"]["leftOnly"],
                "rightOnly": report["effectClosure"]["rightOnly"],
                "jaccard": report["effectClosure"]["jaccard"],
            },
            "summary": report["summary"],
        }, ensure_ascii=False, indent=2))
    else:
        print(encoded)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
