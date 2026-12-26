"""Deterministic logic-only alignment for ProcessModel v0 documents.

The similarity computation reads only `logicAtoms[].id`. Descriptive process
ids, titles, file names, syntax labels and evidence text are copied into the
report for auditability, but never participate in the score.
"""
from __future__ import annotations

from typing import Any, Iterable

from process_model import atom_ids, utc_now


def _coverage(found: set[str], expected: set[str]) -> float | None:
    return round(len(found & expected) / len(expected), 4) if expected else None


def align_by_logic(
    reference: dict[str, Any],
    legacy: dict[str, Any],
    *,
    required_core_atoms: Iterable[str] | None = None,
) -> dict[str, Any]:
    """Compare two ProcessModels using semantic atom ids only.

    Similarity is set algebra over semantic atom ids only. Raw syntax, call
    names, stable ids and AST labels never enter the score computation.
    """
    reference_ids = atom_ids(reference)
    legacy_ids = atom_ids(legacy)
    shared = reference_ids & legacy_ids
    reference_only = reference_ids - legacy_ids
    legacy_only = legacy_ids - reference_ids
    union = reference_ids | legacy_ids
    required = set(required_core_atoms or [])
    missing_reference = required - reference_ids
    missing_legacy = required - legacy_ids
    return {
        "schema": "graphKoda.processAlignment.v0",
        "generatedAt": utc_now(),
        "processKey": reference.get("processKey") or legacy.get("processKey"),
        "comparisonBasis": "logic-atoms-only",
        "nameBasedSignalsUsed": [],
        "reference": {"id": reference["id"], "platform": reference["platform"], "role": reference["role"], "atomCount": len(reference_ids)},
        "legacy": {"id": legacy["id"], "platform": legacy["platform"], "role": legacy["role"], "atomCount": len(legacy_ids)},
        "scores": {
            "allAtomsJaccard": round(len(shared) / len(union), 4) if union else None,
            "referenceAtomsCoveredByLegacy": _coverage(shared, reference_ids),
            "legacyAtomsPresentInReference": _coverage(shared, legacy_ids),
        },
        "sharedAtoms": sorted(shared),
        "referenceOnlyAtoms": sorted(reference_only),
        "legacyOnlyAtoms": sorted(legacy_only),
        "requiredCore": {
            "atoms": sorted(required),
            "referenceCoverage": _coverage(reference_ids, required),
            "legacyCoverage": _coverage(legacy_ids, required),
            "missingInReference": sorted(missing_reference),
            "missingInLegacy": sorted(missing_legacy),
            "converged": bool(required) and not missing_reference and not missing_legacy,
        },
        "perAtom": [
            {
                "id": atom_id,
                "inReference": atom_id in reference_ids,
                "inLegacy": atom_id in legacy_ids,
                "status": "shared" if atom_id in shared else ("reference-only" if atom_id in reference_only else "legacy-only"),
            }
            for atom_id in sorted(union)
        ],
        "conclusion": (
            "Core logic converged on semantic atoms; differences are explicit platform extensions/implementation-specific guards."
            if required and not missing_reference and not missing_legacy
            else "Required core logic is not present on both sides; inspect requiredCore missing lists."
        ),
    }
