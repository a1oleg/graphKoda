#!/usr/bin/env python3
"""Small deterministic interpreter + abstract test-case comparator.

It executes the common process IR (no Camunda, no source parsing) with:
- explicit branch policy (true / false / alternate);
- bounded loop iterations per loop node;
- external calls are terminal observable actions, not executed.

It is an abstract control/effect comparator, not a business oracle.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter, defaultdict
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any

from common_model import (
    DEFAULT_TS_CATALOG,
    common_summary,
    extract_ts_process,
    swift_to_common,
)
from extract import DEFAULT_CATALOG, extract_process

SCHEMA = "graphKoda.processComparison.v1"
DEFAULT_TESTS = [
    {"id": "deny_all", "decisionPolicy": "false", "loopIterations": 0},
    {"id": "contact_branch_no_loops", "decisionPolicy": "false", "choices": [False, True], "loopIterations": 0},
    {"id": "allow_all_once", "decisionPolicy": "true", "choices": [False, True], "loopIterations": 1},
    {"id": "alternate_two_loops", "decisionPolicy": "alternate", "loopIterations": 2},
]


def _calls_by_activity(process: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    result: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for call in process.get("calls", []):
        result[call["activityId"]].append(call)
    return result


def execute(process: dict[str, Any], test_case: dict[str, Any]) -> dict[str, Any]:
    nodes = {node["id"]: node for node in process["nodes"]}
    outgoing: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for edge in process["flow"]:
        outgoing[edge["from"]].append(edge)
    for edges in outgoing.values():
        edges.sort(key=lambda edge: (edge["kind"], edge["to"]))
    calls_by_activity = _calls_by_activity(process)

    decision_policy = test_case.get("decisionPolicy", "false")
    loop_iterations = int(test_case.get("loopIterations", 0))
    max_steps = int(test_case.get("maxSteps", 500))
    loop_visits: Counter[str] = Counter()
    alternate_counter = 0
    explicit_choices = list(test_case.get("choices", []))
    explicit_choice_index = 0
    stack: list[str] = []
    current = process["root"]["id"]
    visited: Counter[str] = Counter()
    node_sequence: list[str] = []
    abstract_trace: list[str] = []
    detailed_trace: list[str] = []
    decisions: list[dict[str, Any]] = []
    executed_calls: list[dict[str, Any]] = []
    steps = 0
    status = "halted"

    def token_for(node: dict[str, Any]) -> tuple[str | None, str | None]:
        kind = node["kind"]
        role = node.get("role")
        if kind in ("entry", "boundary"):
            return None, None
        if kind == "action":
            if role == "call":
                names = [
                    call.get("targetName") or call.get("relation") or "?"
                    for call in calls_by_activity.get(node["id"], [])
                ]
                return "call", f"call:{','.join(names) if names else '?'}"
            if role == "write":
                return "write", f"write:{node.get('label') or '?'}"
            return "action", f"action:{role or node.get('label') or '?'}"
        if kind == "callback":
            return "callback", f"callback:{node.get('label') or '?'}"
        if kind == "decision":
            return "decision", f"decision:{node.get('label') or '?'}"
        if kind == "loop":
            return "loop", f"loop:{node.get('label') or '?'}"
        if kind == "return":
            return "return", "return"
        if kind == "throw":
            return "throw", "throw"
        return str(kind), f"{kind}:{node.get('label') or '?'}"

    while current and steps < max_steps:
        node = nodes.get(current)
        if node is None:
            status = "missing-node"
            break
        visited[current] += 1
        node_sequence.append(current)
        steps += 1
        abstract_token, detailed_token = token_for(node)
        if abstract_token:
            abstract_trace.append(abstract_token)
            detailed_trace.append(detailed_token or abstract_token)
        if node["kind"] == "action" and node.get("role") == "call":
            executed_calls.extend(calls_by_activity.get(current, []))

        edges = outgoing.get(current, [])
        if not edges:
            if stack:
                current = stack.pop()
                continue
            status = {"return": "returned", "throw": "threw"}.get(node["kind"], "completed")
            break

        edge_kinds = {edge["kind"] for edge in edges}
        is_boolean_branch = bool(edge_kinds & {"true", "false"})
        is_option_branch = bool(edge_kinds & {"case", "default"})
        if node["kind"] in ("decision", "loop") or is_boolean_branch or is_option_branch:
            if node["kind"] == "loop":
                want_true = loop_visits[current] < loop_iterations
                loop_visits[current] += 1
                policy = "loop-bound"
            elif is_option_branch and not is_boolean_branch:
                if explicit_choice_index < len(explicit_choices):
                    want_true = bool(explicit_choices[explicit_choice_index])
                    explicit_choice_index += 1
                    policy = "explicit-sequence"
                elif decision_policy == "alternate":
                    want_true = (alternate_counter % 2 == 0)
                    alternate_counter += 1
                    policy = decision_policy
                else:
                    want_true = decision_policy == "true"
                    policy = decision_policy
            else:
                if explicit_choice_index < len(explicit_choices):
                    want_true = bool(explicit_choices[explicit_choice_index])
                    explicit_choice_index += 1
                    policy = "explicit-sequence"
                elif decision_policy == "alternate":
                    want_true = (alternate_counter % 2 == 0)
                    alternate_counter += 1
                    policy = decision_policy
                else:
                    want_true = decision_policy == "true"
                    policy = decision_policy
            if is_boolean_branch:
                wanted_kind = "true" if want_true else "false"
            else:
                wanted_kind = "case" if want_true else "default"
            candidates = [edge for edge in edges if edge["kind"] == wanted_kind]
            if not candidates and is_option_branch:
                candidates = [edge for edge in edges if edge["kind"] in ("case", "default")]
            if not candidates:
                candidates = edges
            chosen = candidates[0]
            decisions.append({
                "activityId": current, "kind": node["kind"], "policy": policy,
                "requested": wanted_kind, "chosen": chosen["kind"],
                "to": chosen["to"],
            })
            current = chosen["to"]
            continue

        callbacks = [edge for edge in edges if edge["kind"] == "callback"]
        continuations = [edge for edge in edges if edge["kind"] != "callback"]
        if callbacks:
            # Execute the inline callback body first, then resume the parent
            # flow from its ordinary continuation edges.
            for edge in reversed(continuations):
                stack.append(edge["to"])
            current = callbacks[0]["to"]
            continue
        preferred = next((edge for edge in edges if edge["kind"] == "next"), edges[0])
        current = preferred["to"]
    else:
        if steps >= max_steps and current:
            status = "step-limit"

    return {
        "status": status,
        "steps": steps,
        "visitedNodeCount": len(visited),
        "nodeSequence": node_sequence,
        "coverage": round(len(visited) / max(1, len(process["nodes"])), 6),
        "abstractTrace": abstract_trace,
        "detailedTrace": detailed_trace,
        "decisions": decisions,
        "executedCalls": [
            {
                "activityId": call["activityId"],
                "targetName": call.get("targetName"),
                "relation": call.get("relation"),
                "confidence": call.get("confidence"),
            }
            for call in executed_calls
        ],
    }


def _trace_similarity(left: list[str], right: list[str]) -> float:
    return round(SequenceMatcher(a=left, b=right, autojunk=False).ratio(), 6)


def _histogram_similarity(left: list[str], right: list[str]) -> float:
    """Cosine similarity of token histograms."""
    lc, rc = Counter(left), Counter(right)
    if not lc and not rc:
        return 1.0
    numerator = sum(lc[key] * rc.get(key, 0) for key in lc)
    import math
    denominator = math.sqrt(sum(v * v for v in lc.values())) * math.sqrt(sum(v * v for v in rc.values()))
    return round(numerator / denominator, 6) if denominator else 0.0


def _jaccard(left: set[str], right: set[str]) -> float:
    if not left and not right:
        return 1.0
    return round(len(left & right) / max(1, len(left | right)), 6)


def compare_processes(
    left: dict[str, Any],
    right: dict[str, Any],
    test_cases: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    tests = test_cases or DEFAULT_TESTS
    rows = []
    for test_case in tests:
        lrun = execute(left, test_case)
        rrun = execute(right, test_case)
        l_calls = {call.get("targetName") for call in lrun["executedCalls"] if call.get("targetName")}
        r_calls = {call.get("targetName") for call in rrun["executedCalls"] if call.get("targetName")}
        rows.append({
            "testCase": test_case,
            "left": lrun,
            "right": rrun,
            "abstractTraceEqual": lrun["abstractTrace"] == rrun["abstractTrace"],
            "abstractTraceSimilarity": _trace_similarity(lrun["abstractTrace"], rrun["abstractTrace"]),
            "tokenHistogramSimilarity": _histogram_similarity(lrun["abstractTrace"], rrun["abstractTrace"]),
            "callTargetJaccard": _jaccard(l_calls, r_calls),
        })
    return {
        "schema": SCHEMA,
        "left": {**common_summary(left), "language": left.get("language"), "root": left.get("root", {}).get("label")},
        "right": {**common_summary(right), "language": right.get("language"), "root": right.get("root", {}).get("label")},
        "tests": rows,
        "summary": {
            "testCount": len(rows),
            "abstractTraceEqualCount": sum(1 for row in rows if row["abstractTraceEqual"]),
            "meanAbstractTraceSimilarity": round(sum(row["abstractTraceSimilarity"] for row in rows) / max(1, len(rows)), 6),
            "meanTokenHistogramSimilarity": round(sum(row["tokenHistogramSimilarity"] for row in rows) / max(1, len(rows)), 6),
            "meanCallTargetJaccard": round(sum(row["callTargetJaccard"] for row in rows) / max(1, len(rows)), 6),
        },
        "interpretation": "Abstract control/effect trace comparison over branch policies; not business-input equivalence and not proof of bisimulation.",
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--swift-function", default="submodules/telegram-ios/submodules/TelegramCore/Sources/UpdatePeers.swift:142:0:222:1")
    parser.add_argument("--ts-function", default="src/global/reducers/users.ts:65:7:81:1")
    parser.add_argument("--out", type=Path)
    args = parser.parse_args(argv)
    left = swift_to_common(extract_process(Path(DEFAULT_CATALOG), function_id=args.swift_function))
    right = extract_ts_process(Path(DEFAULT_TS_CATALOG), function_id=args.ts_function)
    report = compare_processes(left, right)
    encoded = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(encoded, encoding="utf-8")
        print(json.dumps(report["summary"], ensure_ascii=False, indent=2))
    else:
        print(encoded)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
