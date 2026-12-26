"""Shared helpers for graphKoda's language-neutral ProcessModel v0 layer.

ProcessModel is intentionally smaller than the evidence-level canonical graph:
it describes observable process logic (states, decisions and effects), with
links back to raw graph nodes. Cross-platform alignment reads only these
semantic atoms; raw function names, file names and AST labels never take part
in the similarity score.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

SCHEMA = "graphKoda.processModel.v0"
MODEL_VERSION = "0.1.0"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


_WORD_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_CAMEL_RE = re.compile(r"[A-Z]+(?=[A-Z][a-z]|$)|[A-Z]?[a-z]+|[0-9]+")


def identifier_words(identifier: str) -> list[str]:
    """Split camelCase/snake_case into lowercase words without changing meaning."""
    words: list[str] = []
    for part in re.split(r"[_\W]+", identifier):
        if not part:
            continue
        for match in _CAMEL_RE.findall(part):
            word = match.lower()
            if word:
                words.append(word)
    return words


def stem_word(word: str) -> str:
    """Small language-neutral stemmer for the lexical forms in Telegram code."""
    w = word.lower()
    irregular = {
        "stories": "story",
        "usernames": "username",
        "subscriptions": "subscription",
        "flags": "flag",
        "presences": "presence",
        "peers": "peer",
        "users": "user",
        "ids": "id",
        "properties": "property",
        "props": "prop",
        "fields": "field",
        "values": "value",
        "entries": "entry",
        "indices": "index",
        "colors": "color",
        "photos": "photo",
        "messages": "message",
        "chats": "chat",
        "contacts": "contact",
    }
    if w in irregular:
        return irregular[w]
    if len(w) > 4 and w.endswith("ies"):
        return f"{w[:-3]}y"
    if len(w) > 4 and w.endswith("es") and w[-3] in "sxzh":
        return w[:-2]
    if len(w) > 3 and w.endswith("s") and not w.endswith("ss"):
        return w[:-1]
    return w


def syntax_words(text: str) -> set[str]:
    """Bag of normalized words from source syntax (identifiers split + stemmed)."""
    result: set[str] = set()
    for raw in _WORD_RE.findall(text or ""):
        for word in identifier_words(raw):
            result.add(stem_word(word))
    return result


def syntax_words_with_raw(text: str) -> dict[str, set[str]]:
    """Return both word-level and raw-identifier sets for phrase detection."""
    raw: set[str] = set()
    words: set[str] = set()
    for identifier in _WORD_RE.findall(text or ""):
        raw.add(identifier.lower())
        for word in identifier_words(identifier):
            words.add(stem_word(word))
    return {"raw": raw, "words": words}


@dataclass(frozen=True)
class AtomDefinition:
    id: str
    group: str
    description: str


def atom_record(definition: AtomDefinition, evidence_ids: Iterable[str], *, details: dict[str, Any] | None = None) -> dict[str, Any]:
    ids = sorted({str(item) for item in evidence_ids if item})
    record: dict[str, Any] = {
        "id": definition.id,
        "group": definition.group,
        "description": definition.description,
        "evidenceIds": ids,
        "evidenceCount": len(ids),
    }
    if details:
        record["details"] = details
    return record


def state_record(state_id: str, *, operations: Iterable[str], fields: Iterable[str], evidence_ids: Iterable[str] = ()) -> dict[str, Any]:
    return {
        "id": state_id,
        "operations": sorted(set(operations)),
        "fields": sorted(set(fields)),
        "evidenceIds": sorted(set(evidence_ids)),
    }


def process_model(
    *,
    process_id: str,
    title: str,
    process_key: str | None,
    platform: str,
    role: str,
    summary: str,
    triggers: list[dict[str, Any]],
    states: list[dict[str, Any]],
    steps: list[dict[str, Any]],
    atoms: list[dict[str, Any]],
    evidence: list[dict[str, Any]],
    metadata: dict[str, Any] | None = None,
    extensions: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build a ProcessModel v0 document."""
    model = {
        "schema": SCHEMA,
        "modelVersion": MODEL_VERSION,
        "id": process_id,
        "processKey": process_key,
        "title": title,
        "platform": platform,
        "role": role,
        "summary": summary,
        "triggers": triggers,
        "states": states,
        "steps": steps,
        "logicAtoms": atoms,
        "extensions": extensions or [],
        "evidence": evidence,
        "metadata": metadata or {},
    }
    validate_process_model(model)
    return model


def validate_process_model(model: dict[str, Any]) -> None:
    """Small dependency-free structural validator for ProcessModel v0."""
    required = ["schema", "modelVersion", "id", "title", "platform", "role", "triggers", "states", "steps", "logicAtoms", "evidence"]
    for field in required:
        if field not in model:
            raise ValueError(f"ProcessModel is missing required field {field!r}")
    if model["schema"] != SCHEMA:
        raise ValueError(f"Unexpected ProcessModel schema: {model['schema']!r}")
    if model["role"] not in {"reference", "legacy", "ui-reference"}:
        raise ValueError(f"Unexpected ProcessModel role: {model['role']!r}")
    atom_ids = [atom["id"] for atom in model["logicAtoms"]]
    if len(atom_ids) != len(set(atom_ids)):
        raise ValueError("Duplicate logic atom ids")
    for atom in model["logicAtoms"]:
        if not isinstance(atom.get("evidenceIds"), list) or not atom["evidenceIds"]:
            raise ValueError(f"Logic atom {atom.get('id')} must carry source evidence ids")
    step_ids = [step["id"] for step in model["steps"]]
    if len(step_ids) != len(set(step_ids)):
        raise ValueError("Duplicate process step ids")
    if len({(evidence.get("stableId"), evidence.get("unit")) for evidence in model["evidence"]}) != len(model["evidence"]):
        raise ValueError("Duplicate evidence records")


def atom_ids(model: dict[str, Any]) -> set[str]:
    return {atom["id"] for atom in model.get("logicAtoms", [])}


def evidence_index(model: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {item["stableId"]: item for item in model.get("evidence", [])}
