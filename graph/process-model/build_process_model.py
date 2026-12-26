#!/usr/bin/env python3
"""Build ProcessModel v0 artifacts: Loom UI model + logic-aligned user.update pilot.

Run from anywhere with the graphKoda venv:
  .venv/Scripts/python.exe graph/process-model/build_process_model.py
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import duckdb

from alignment import align_by_logic
from graph_facts import collect_logic_facts, resolve_catalog, summarize_fact_kinds
from loom_extractor import extract_loom_model
from loom_host_linker import link_loom_model
from process_model import SCHEMA, MODEL_VERSION, read_json, utc_now, write_json
from process_model_v1 import V1_SCHEMA, V1_VERSION, build_user_update_v1_set
from user_update_lift import build_user_update_process

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
DEFAULT_GRAPH_DATA_ROOT = REPO_ROOT.parent / "graphKoda-data"
DEFAULT_SOURCE_ROOT = REPO_ROOT.parent / "telegram-macos"
DEFAULT_OUT_DIR = DEFAULT_GRAPH_DATA_ROOT / "process-model"


def read_catalog_provenance(catalog_path: Path) -> dict[str, Any] | None:
    con = duckdb.connect(str(catalog_path), read_only=True)
    try:
        rows = con.execute("SELECT id, metadata_json FROM extraction_provenance").fetchall()
        if not rows:
            return None
        first = json.loads(rows[0][1])
        # Compact source identity; full raw provenance stays in the graph catalog.
        return {
            "id": first.get("id"),
            "source_revision": first.get("source_revision"),
            "source_dirty_fingerprint": first.get("source_dirty_fingerprint"),
            "extractor_commit": first.get("extractor_commit"),
            "extracted_at": first.get("extracted_at"),
        }
    finally:
        con.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--graph-data-root", type=Path, default=DEFAULT_GRAPH_DATA_ROOT)
    parser.add_argument("--source-root", type=Path, default=DEFAULT_SOURCE_ROOT)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--manifest", type=Path, default=SCRIPT_DIR / "pilots" / "user-update.json")
    args = parser.parse_args()

    graph_data_root = args.graph_data_root.resolve()
    source_root = args.source_root.resolve()
    out_dir = args.out_dir.resolve()
    manifest = read_json(args.manifest)
    pilot_dir = out_dir / "pilots" / "user-update"

    models: dict[str, dict[str, Any]] = {}
    raw_facts_by_side: dict[str, list[dict[str, Any]]] = {}
    for side in ("reference", "legacy"):
        config = manifest[side]
        catalog_path = resolve_catalog(graph_data_root, config["profile"])
        facts = collect_logic_facts(catalog_path, config["units"])
        raw_facts_by_side[side] = facts
        models[side] = build_user_update_process(
            manifest=manifest, side=side, facts=facts,
            catalog_path=str(catalog_path),
            provenance=read_catalog_provenance(catalog_path),
        )
        write_json(pilot_dir / f"{side}.process.json", models[side])

    alignment = align_by_logic(
        models["reference"], models["legacy"],
        required_core_atoms=manifest["requiredCoreAtoms"],
    )
    write_json(pilot_dir / "alignment.json", alignment)

    v1_reference, v1_legacy, port_contract = build_user_update_v1_set(
        models["reference"], models["legacy"], alignment, raw_facts_by_side,
    )
    write_json(pilot_dir / "reference.v1.process.json", v1_reference)
    write_json(pilot_dir / "legacy.v1.process.json", v1_legacy)
    write_json(pilot_dir / "portContract.v1.json", port_contract)

    loom_source = source_root
    loom = extract_loom_model(loom_source, include_tests=False)
    write_json(out_dir / "loom" / "loom-model.json", loom)
    macos_catalog = resolve_catalog(graph_data_root, manifest["reference"]["profile"])
    loom_linked = link_loom_model(loom, str(macos_catalog))
    write_json(out_dir / "loom" / "loom-host-model.json", loom_linked)
    sample_loom = next((process for process in loom["processes"] if process["id"].startswith("loom:packages/")), None)
    sample_linked = next(
        (process for process in loom_linked["processes"]
         if process["id"].startswith("loom:packages/")
         if any(step.get("hostBinding", {}).get("status") == "linked" for step in process["steps"])),
        None,
    )

    summary = {
        "schema": "graphKoda.processModelBuild.v0",
        "modelVersion": MODEL_VERSION,
        "generatedAt": utc_now(),
        "artifacts": {
            "reference": str(pilot_dir / "reference.process.json"),
            "legacy": str(pilot_dir / "legacy.process.json"),
            "alignment": str(pilot_dir / "alignment.json"),
            "referenceV1": str(pilot_dir / "reference.v1.process.json"),
            "legacyV1": str(pilot_dir / "legacy.v1.process.json"),
            "portContractV1": str(pilot_dir / "portContract.v1.json"),
            "loom": str(out_dir / "loom" / "loom-model.json"),
            "loomHost": str(out_dir / "loom" / "loom-host-model.json"),
        },
        "userUpdatePilot": {
            "processKey": manifest["processKey"],
            "requiredCoreAtoms": manifest["requiredCoreAtoms"],
            "reference": {
                "platform": models["reference"]["platform"],
                "role": models["reference"]["role"],
                "rawFactCount": len(raw_facts_by_side["reference"]),
                "rawFactKinds": summarize_fact_kinds(raw_facts_by_side["reference"]),
                "atoms": [atom["id"] for atom in models["reference"]["logicAtoms"]],
                "states": [state["id"] for state in models["reference"]["states"]],
            },
            "legacy": {
                "platform": models["legacy"]["platform"],
                "role": models["legacy"]["role"],
                "rawFactCount": len(raw_facts_by_side["legacy"]),
                "rawFactKinds": summarize_fact_kinds(raw_facts_by_side["legacy"]),
                "atoms": [atom["id"] for atom in models["legacy"]["logicAtoms"]],
                "states": [state["id"] for state in models["legacy"]["states"]],
            },
            "alignment": {
                "comparisonBasis": alignment["comparisonBasis"],
                "nameBasedSignalsUsed": alignment["nameBasedSignalsUsed"],
                "scores": alignment["scores"],
                "sharedAtoms": alignment["sharedAtoms"],
                "referenceOnlyAtoms": alignment["referenceOnlyAtoms"],
                "legacyOnlyAtoms": alignment["legacyOnlyAtoms"],
                "requiredCore": alignment["requiredCore"],
                "conclusion": alignment["conclusion"],
            },
        },
        "loom": {
            "sourceRoot": loom["sourceRoot"],
            "counts": loom["counts"],
            "topCallTargets": loom["topCallTargets"][:20],
            "topImports": loom["topImports"][:15],
            "hostLinks": {
                "counts": loom_linked["counts"],
                "registrationDiagnostics": loom_linked["registrationDiagnostics"],
                "topLinkedTargets": loom_linked["topLinkedTargets"][:20],
                "topUnlinkedTargets": loom_linked["topUnlinkedTargets"][:20],
            },
            "sampleProcess": {
                "id": sample_loom["id"] if sample_loom else None,
                "title": sample_loom["title"] if sample_loom else None,
                "steps": sample_loom["steps"][:8] if sample_loom else [],
            } if sample_loom else None,
            "sampleLinkedProcess": {
                "id": sample_linked["id"] if sample_linked else None,
                "title": sample_linked["title"] if sample_linked else None,
                "steps": [
                    {
                        "kind": step["kind"], "target": step.get("target"),
                        "hostBinding": step.get("hostBinding"),
                    }
                    for step in (sample_linked["steps"] if sample_linked else [])[:8]
                ],
            } if sample_linked else None,
        },
        "userUpdateV1": {
            "schema": V1_SCHEMA,
            "modelVersion": V1_VERSION,
            "reference": {
                "id": v1_reference["id"],
                "nodes": len(v1_reference["nodes"]),
                "stepsOrDecisions": sum(1 for node in v1_reference["nodes"] if node["kind"] in {"step", "decision"}),
                "flowEdges": len(v1_reference["flow"]["edges"]),
                "branchEdges": sum(1 for edge in v1_reference["flow"]["edges"] if edge["kind"] == "BRANCH"),
                "exits": v1_reference["flow"]["exits"],
                "stateSlots": [slot["id"] for slot in v1_reference["stateSlots"]],
            },
            "legacy": {
                "id": v1_legacy["id"],
                "nodes": len(v1_legacy["nodes"]),
                "stepsOrDecisions": sum(1 for node in v1_legacy["nodes"] if node["kind"] in {"step", "decision"}),
                "flowEdges": len(v1_legacy["flow"]["edges"]),
                "branchEdges": sum(1 for edge in v1_legacy["flow"]["edges"] if edge["kind"] == "BRANCH"),
                "exits": v1_legacy["flow"]["exits"],
                "stateSlots": [slot["id"] for slot in v1_legacy["stateSlots"]],
            },
            "portContract": {
                "comparisonLevel": port_contract["comparisonLevel"],
                "requiredCoreNodeIds": port_contract["requiredCoreNodeIds"],
                "coveredRequiredCoreNodeIds": port_contract["targetCoverage"]["coveredRequiredCoreNodeIds"],
                "missingRequiredCoreNodeIds": port_contract["targetCoverage"]["missingRequiredCoreNodeIds"],
                "missingReferenceParityNodeIds": port_contract["targetCoverage"]["missingReferenceParityNodeIds"],
                "acceptedTargetOnlyNodeIds": port_contract["acceptedTargetOnlyNodeIds"],
            },
        },
    }
    write_json(out_dir / "summary.json", summary)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
