"""Read source-backed logic facts from a graphKoda canonical DuckDB catalog.

The reader is shared by language adapters. It preserves raw syntax and stable
ids as evidence, while the lift stage maps language-specific syntax to the
language-neutral ProcessModel atoms.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import duckdb

GRAPH_PROFILES = {
    "web": Path("cache") / "function-flow.duckdb",
    "macos": Path("telegram-macos") / "cache" / "function-flow.duckdb",
}

FACT_LABEL_GROUPS = [
    ("call", {"Call"}),
    ("decision", {"Branch"}),
    ("write", {"Assignment", "ValueWrite"}),
    ("return", {"Return", "Throw"}),
    ("binding", {"LocalBinding", "Property"}),
    ("parameter", {"Parameter"}),
]


def resolve_catalog(graph_data_root: Path, profile: str) -> Path:
    relative = GRAPH_PROFILES.get(profile)
    if relative is None:
        raise ValueError(f"Unknown graph profile {profile!r}; expected one of {sorted(GRAPH_PROFILES)}")
    return (Path(graph_data_root) / relative).resolve()


def _fact_kind(labels: list[str]) -> str | None:
    label_set = set(labels)
    for kind, needed in FACT_LABEL_GROUPS:
        if label_set & needed:
            return kind
    return None


def _is_ts_or_swift_related(labels: list[str]) -> bool:
    """Keep only facts that describe logic rather than pure syntax containers."""
    return bool(set(labels) & {"Call", "Branch", "Assignment", "ValueWrite", "Return", "Throw", "LocalBinding", "Property", "Parameter"})


def collect_logic_facts(catalog_path: Path, units: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return raw function-body facts for explicit unit ranges (seed manifest)."""
    if not catalog_path.is_file():
        raise FileNotFoundError(catalog_path)
    con = duckdb.connect(str(catalog_path), read_only=True)
    facts: dict[str, dict[str, Any]] = {}
    try:
        for unit in units:
            rows = con.execute(
                """
                SELECT stable_id, labels, props_json
                FROM canonical_entities
                WHERE json_extract_string(props_json, '$.repoRelativePath') = ?
                  AND CAST(json_extract_string(props_json, '$.startLine') AS INTEGER) >= ?
                  AND CAST(json_extract_string(props_json, '$.startLine') AS INTEGER) <= ?
                ORDER BY CAST(json_extract_string(props_json, '$.startLine') AS INTEGER),
                         CAST(json_extract_string(props_json, '$.startColumn') AS INTEGER),
                         stable_id
                """,
                [unit["file"], int(unit["startLine"]), int(unit["endLine"])],
            ).fetchall()
            for stable_id, labels, props_raw in rows:
                labels = list(labels or [])
                props = json.loads(props_raw)
                syntax = props.get("syntax") or props.get("signature") or props.get("valueText") or ""
                kind = _fact_kind(labels)
                derived_return = False
                if not kind and re.match(r"^\s*return\b", syntax):
                    kind = "return"
                    derived_return = True
                if not kind or (not derived_return and not _is_ts_or_swift_related(labels)) or stable_id in facts:
                    continue
                name = props.get("name") or props.get("calleeName") or ""
                facts[stable_id] = {
                    "stableId": stable_id,
                    "unit": unit["name"],
                    "file": unit["file"],
                    "kind": kind,
                    "labels": labels,
                    "syntax": syntax,
                    "name": name,
                    "startLine": props.get("startLine"),
                    "endLine": props.get("endLine"),
                    "resolutionStatus": props.get("resolutionStatus"),
                    "rawProps": {key: props.get(key) for key in (
                        "name", "calleeName", "receiverText", "syntaxKind", "returnKind", "operator",
                        "targetText", "valueText", "argumentsCount",
                    ) if props.get(key) is not None},
                }
    finally:
        con.close()
    return sorted(facts.values(), key=lambda item: (item["file"], item["startLine"] or 0, item["stableId"]))


def summarize_fact_kinds(facts: list[dict[str, Any]]) -> dict[str, int]:
    result: dict[str, int] = {}
    for fact in facts:
        result[fact["kind"]] = result.get(fact["kind"], 0) + 1
    return dict(sorted(result.items()))
