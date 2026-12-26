"""Deterministic validator/scorer for candidate composite Cypher rule variants.

This is the execution side of an LLM distillation loop: an LLM may propose
candidate roles/topologies/parameters, but this script compiles them into the
approved templates, runs them read-only against Neo4j and reports support,
evidence and novelty. It never labels nodes by itself and never writes the
pattern subgraph.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import time
from pathlib import Path
from typing import Any

from extract import (
    DEFAULT_DATA_ROOT,
    DEFAULT_ENV_FILE,
    DEFAULT_LIBRARY,
    NEO4J_DATABASES,
    TARGET_ORDER,
    build_template_params,
    load_library,
    open_driver,
)


TEMPLATE_RULE_DEFAULTS = {
    "role_cooccurrence": {"topology": "same_scope"},
    "receiver_write_cooccurrence": {"params": {"minMatches": 2}},
    "nested_object_spread": {},
}
TOPOLOGY_WEIGHT = {"same_scope": 1, "same_receiver_root": 2, "same_receiver_exact": 3}


def candidate_signature(candidate: dict[str, Any]) -> str:
    if candidate["template"] == "role_cooccurrence":
        payload = {
            "template": candidate["template"],
            "topology": candidate.get("topology", "same_scope"),
            "roles": sorted(set(candidate.get("roles") or [])),
        }
    else:
        payload = {
            "template": candidate["template"],
            "params": candidate.get("params") or {},
        }
    return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def rule_signature(rule: dict[str, Any]) -> str:
    return candidate_signature(rule)


def normalize_candidate(candidate: dict[str, Any], index: int) -> dict[str, Any]:
    item = dict(candidate)
    item.setdefault("category", "algorithm")
    item["id"] = str(item.get("candidateId") or item.get("id") or f"candidate-{index + 1}")
    if item["template"] in TEMPLATE_RULE_DEFAULTS:
        for key, value in TEMPLATE_RULE_DEFAULTS[item["template"]].items():
            item.setdefault(key, value)
    return item


def evaluate_candidate(driver, library: dict[str, Any], candidate: dict[str, Any]) -> dict[str, Any]:
    started = time.monotonic()
    template = library["templates"].get(candidate["template"])
    if template is None:
        return {"candidateId": candidate["id"], "valid": False, "error": f"unknown template: {candidate['template']}"}
    try:
        parameters = build_template_params(library, candidate)
    except Exception as error:
        return {"candidateId": candidate["id"], "valid": False, "error": str(error)}

    per_target: dict[str, Any] = {}
    total_instances = 0
    total_evidence = 0
    files: set[str] = set()
    for target in TARGET_ORDER:
        if target not in (candidate.get("appliesTo") or TARGET_ORDER):
            per_target[target] = {"instances": 0, "evidence": 0, "files": 0, "samples": []}
            continue
        database = NEO4J_DATABASES[target]
        with driver.session(database=database, notifications_min_severity="OFF") as session:
            rows = list(session.run(template["cypher"], **parameters))
        evidence_count = sum(len(row.get("evidence") or []) for row in rows)
        target_files = {row.get("fnFile") or "" for row in rows if row.get("fnFile")}
        files.update(target_files)
        total_instances += len(rows)
        total_evidence += evidence_count
        samples = [
            {
                "fnStableId": row.get("fnStableId"),
                "fnName": row.get("fnName") or "",
                "fnFile": row.get("fnFile") or "",
                "topologyKey": row.get("topologyKey") or "",
                "evidenceCount": len(row.get("evidence") or []),
            }
            for row in sorted(rows, key=lambda item: str(item.get("fnStableId") or ""))[:3]
        ]
        per_target[target] = {
            "instances": len(rows), "evidence": evidence_count,
            "files": len(target_files), "samples": samples,
        }

    web = per_target["web-ts"]["instances"]
    mac = per_target["macos-swift"]["instances"]
    topology = candidate.get("topology") or ("same_scope" if candidate["template"] == "role_cooccurrence" else "template")
    strength = TOPOLOGY_WEIGHT.get(topology, 1)
    highest = max(web, mac)
    return {
        "candidateId": candidate["id"],
        "valid": True,
        "template": candidate["template"],
        "topology": topology,
        "roles": sorted(set(candidate.get("roles") or [])),
        "parameters": parameters,
        "appliesTo": candidate.get("appliesTo") or list(TARGET_ORDER),
        "perTarget": per_target,
        "supportTotal": total_instances,
        "evidenceTotal": total_evidence,
        "distinctFiles": len(files),
        "crossTargetShare": round((web + mac) / (2 * highest), 4) if highest else 0.0,
        "topologyStrength": strength,
        "score": round(total_instances * strength, 2),
        "durationMs": int(round((time.monotonic() - started) * 1000)),
        "signature": candidate_signature(candidate),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidates", type=Path, default=Path(__file__).with_name("candidates.seed.json"))
    parser.add_argument("--library", type=Path, default=DEFAULT_LIBRARY)
    parser.add_argument("--neo4j-env-file", type=Path, default=DEFAULT_ENV_FILE)
    parser.add_argument("--output", type=Path, default=None)
    parser.add_argument("--min-support", type=int, default=10)
    args = parser.parse_args()

    library_path = args.library.resolve()
    library = load_library(library_path)
    raw = json.loads(args.candidates.read_text(encoding="utf-8"))
    candidates = [normalize_candidate(item, index) for index, item in enumerate(raw.get("candidates") or raw)]
    existing_signatures = {rule_signature(rule) for rule in library["rules"]}
    driver = open_driver(args.neo4j_env_file)
    results: list[dict[str, Any]] = []
    try:
        for candidate in candidates:
            result = evaluate_candidate(driver, library, candidate)
            result["alreadyInLibrary"] = result.get("signature") in existing_signatures
            if result.get("valid"):
                if result["alreadyInLibrary"]:
                    result["decision"] = "existing"
                elif result["supportTotal"] < args.min_support:
                    result["decision"] = "reject_low_support"
                else:
                    result["decision"] = "promote_for_review"
            else:
                result["decision"] = "invalid"
            results.append(result)
            if result.get("valid"):
                print(
                    f"{candidate['id']}: support={result['supportTotal']} "
                    f"(web={result['perTarget']['web-ts']['instances']}, "
                    f"mac={result['perTarget']['macos-swift']['instances']}) "
                    f"topology={result['topology']} decision={result['decision']}",
                    flush=True,
                )
            else:
                print(f"{candidate['id']}: INVALID {result['error']}", flush=True)
    finally:
        driver.close()

    report = {
        "schema": "graphKoda.patternCandidateReport.v1",
        "library": {"id": library["id"], "version": library["version"], "schema": library["schema"]},
        "candidatesFile": str(args.candidates.resolve()),
        "minSupport": args.min_support,
        "topologyWeights": TOPOLOGY_WEIGHT,
        "results": results,
    }
    output = args.output or (DEFAULT_DATA_ROOT / "logs" / "pattern-extract" / "candidate-report.json")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"report: {output}")
    return 0 if all(item.get("valid") for item in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
