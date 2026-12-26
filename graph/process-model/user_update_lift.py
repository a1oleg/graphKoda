"""Deterministic semantic lift for the user.update process pilot.

Input: raw syntax facts for explicitly seeded implementation units in the
macOS reference graph and the legacy TS graph.

Output: ProcessModel logic atoms that describe WHAT the process does (guard,
transform, validation, cascade, persistence), not which syntax or helper names
it uses. Atoms from the two platforms are compared by their semantic ids only.
"""
from __future__ import annotations

import re
from collections import Counter
from typing import Any, Callable

from process_model import (
    AtomDefinition, atom_ids, atom_record, evidence_index, identifier_words,
    process_model, state_record, stem_word, syntax_words, utc_now,
)


ATOMS = {
    "guard.min_preserves_full": AtomDefinition(
        "guard.min_preserves_full", "guard",
        "A minimal incoming user snapshot must not downgrade an existing full/local user record; the existing full data is kept or merged under a min guard.",
    ),
    "guard.skip_equal_usernames": AtomDefinition(
        "guard.skip_equal_usernames", "guard",
        "A deep-equality check on usernames avoids applying/replacing a redundant username value.",
    ),
    "validation.require_identity": AtomDefinition(
        "validation.require_identity", "validation",
        "A record update is accepted only when the resulting identity and record type remain present.",
    ),
    "transform.merge_user_snapshot": AtomDefinition(
        "transform.merge_user_snapshot", "transform",
        "Incoming snapshot fields are merged with an existing user record while existing fields remain represented.",
    ),
    "cleanup.omit_undefined_fields": AtomDefinition(
        "cleanup.omit_undefined_fields", "transform",
        "Undefined/absent optional fields are omitted from the normalized user record.",
    ),
    "conditional.contact_update": AtomDefinition(
        "conditional.contact_update", "cascade",
        "The user's contact signal (isContact/contact flag) branches into a secondary contact-related state update.",
    ),
    "effect.reconcile_story_subscriptions": AtomDefinition(
        "effect.reconcile_story_subscriptions", "cascade",
        "Contact/visibility changes trigger reconciliation of hidden/filtered story subscriptions.",
    ),
    "effect.persist_user_record": AtomDefinition(
        "effect.persist_user_record", "effect",
        "The merged/updated user record is persisted into the user/peer store (transaction or reducer state).",
    ),
    "effect.update_presence": AtomDefinition(
        "effect.update_presence", "effect",
        "User presence/status data is merged or updated as a separate effect of applying the snapshot.",
    ),
}

ATOM_ORDER = [
    "validation.require_identity",
    "guard.min_preserves_full",
    "guard.skip_equal_usernames",
    "transform.merge_user_snapshot",
    "cleanup.omit_undefined_fields",
    "conditional.contact_update",
    "effect.reconcile_story_subscriptions",
    "effect.persist_user_record",
    "effect.update_presence",
]


def _fact_words(fact: dict[str, Any]) -> set[str]:
    text = " ".join(
        str(part) for part in (fact.get("syntax"), fact.get("name"), *(fact.get("rawProps") or {}).values())
        if part is not None
    )
    return syntax_words(text)


def _fact_text(fact: dict[str, Any]) -> str:
    return " ".join(
        str(part) for part in (fact.get("syntax"), fact.get("name"), *(fact.get("rawProps") or {}).values())
        if part is not None
    )


def _select(facts: list[dict[str, Any]], predicate: Callable[[dict[str, Any], set[str]], bool]) -> list[str]:
    selected: list[str] = []
    for fact in facts:
        words = _fact_words(fact)
        if predicate(fact, words):
            selected.append(fact["stableId"])
    return selected


def _merge_rule(fact: dict[str, Any], words: set[str]) -> bool:
    # Language-specific syntax is handled by the language adapters below: a
    # Swift merge/union call and a TS object-spread merge both mean the same
    # language-neutral transform.
    if "merge" in words or "union" in words:
        return bool(words & {"telegram", "user", "peer"}) and fact["kind"] in {"call", "write", "return", "decision"}
    if fact["kind"] in {"write", "return", "call", "binding"}:
        text = _fact_text(fact).lower()
        if re.search(r"\.\.\.\s*(?:user|userupdate|updateduser)\b", text):
            return True
    return False


def _persist_rule(fact: dict[str, Any], words: set[str]) -> bool:
    if fact["kind"] != "call":
        return fact["kind"] in {"return", "write"} and "user" in words and bool(re.search(r"\bbyId\b", _fact_text(fact)))
    # Persist calls write through a transaction/store boundary; ignore local
    # collection mutations such as `userFlags.insert(...)`.
    raw_name = re.sub(r"[^a-z0-9]", "", (fact.get("name") or "").lower())
    if re.search(r"update(?:peers|users|peerpresences)internal", raw_name):
        return not bool(words & {"chat", "presence", "cached"})
    return False


def lift_user_update_atoms(facts: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Map raw facts to semantic atoms. Does not receive or use function names."""
    evidence_by_id = {fact["stableId"]: fact for fact in facts}

    decisions = [fact for fact in facts if fact["kind"] == "decision"]
    calls = [fact for fact in facts if fact["kind"] == "call"]
    all_facts = facts

    atom_evidence: dict[str, list[str]] = {}

    # 1. Min/full guard: a decision references the min flag together with user data.
    min_identifier = re.compile(r"\bisMin\b")
    atom_evidence["guard.min_preserves_full"] = _select(
        decisions, lambda fact, words: bool(min_identifier.search(_fact_text(fact))),
    )

    # 2. Partial snapshot merge: a merge/union operation or object-spread merge.
    atom_evidence["transform.merge_user_snapshot"] = _select(all_facts, _merge_rule)

    # 3. Contact signal branches into secondary contact state.
    contact_evidence = _select(
        all_facts,
        lambda fact, words: "contact" in words and fact["kind"] in {"decision", "call", "write", "return"},
    )
    contact_decision_evidence = [fact["stableId"] for fact in decisions if "contact" in _fact_words(fact)]
    atom_evidence["conditional.contact_update"] = sorted(set(contact_evidence + contact_decision_evidence))

    # 4. Persist user record.
    atom_evidence["effect.persist_user_record"] = _select(all_facts, _persist_rule)

    # 5. Skip redundant username write via deep equality.
    # Equality conditions such as `areDeepEqual(...)` are both a call and a
    # branch in the canonical TS graph, and our fact reader assigns one primary
    # kind. Accept decision/call facts here so the semantic guard is not lost.
    equality_conditions = [fact for fact in all_facts if fact["kind"] in {"decision", "call"}]
    atom_evidence["guard.skip_equal_usernames"] = _select(
        equality_conditions,
        lambda fact, words: "equal" in words and "username" in words,
    )

    # 6. Identity validation: decisions separately assert id and type presence.
    # Both identity and type assertions must belong to the same implementation
    # unit; this avoids combining unrelated branch fragments from another unit.
    validation_evidence: list[str] = []
    for unit in sorted({fact["unit"] for fact in decisions}):
        unit_decisions = [fact for fact in decisions if fact["unit"] == unit]
        ids = _select(unit_decisions, lambda fact, words: "id" in words)
        types = _select(unit_decisions, lambda fact, words: "type" in words)
        if ids and types:
            validation_evidence.extend(ids)
            validation_evidence.extend(types)
    atom_evidence["validation.require_identity"] = sorted(set(validation_evidence))

    # 7. Undefined/absent optional-field cleanup.
    atom_evidence["cleanup.omit_undefined_fields"] = _select(
        all_facts,
        lambda fact, words: "omit" in words and fact["kind"] in {"call", "write", "return"},
    )

    # 8. Story visibility/subscription reconciliation on contact changes.
    atom_evidence["effect.reconcile_story_subscriptions"] = _select(
        all_facts,
        lambda fact, words: ("story" in words and ({"hidden", "subscription", "filtered"} & words)),
    )

    # 9. Separate presence/status effect.
    atom_evidence["effect.update_presence"] = _select(
        all_facts,
        lambda fact, words: "presence" in words and fact["kind"] in {"call", "write", "return", "decision"},
    )

    atoms: list[dict[str, Any]] = []
    for atom_id in [a.id for a in ATOMS.values()]:
        ids = atom_evidence.get(atom_id, [])
        if not ids:
            continue
        details = {"units": sorted({evidence_by_id[item]["unit"] for item in ids if item in evidence_by_id})}
        atoms.append(atom_record(ATOMS[atom_id], ids, details=details))
    atoms.sort(key=lambda atom: ATOM_ORDER.index(atom["id"]) if atom["id"] in ATOM_ORDER else 999)

    # Derive field concepts only as descriptive metadata, never as matching keys.
    all_words: set[str] = set()
    for fact in all_facts:
        all_words |= _fact_words(fact)
    field_concepts: list[str] = []
    for field_id, predicate in [
        ("min", lambda w: "min" in w),
        ("contact", lambda w: "contact" in w),
        ("username", lambda w: "username" in w),
        ("story.hidden", lambda w: "story" in w and "hidden" in w),
        ("story.subscription", lambda w: "subscription" in w),
        ("presence", lambda w: "presence" in w),
        ("access.hash", lambda w: "access" in w and "hash" in w),
        ("photo", lambda w: "photo" in w),
        ("flags", lambda w: "flag" in w),
        ("bot.info", lambda w: "bot" in w),
        ("display.color", lambda w: "color" in w),
        ("emoji", lambda w: "emoji" in w),
        ("id", lambda w: "id" in w),
        ("type", lambda w: "type" in w),
    ]:
        if predicate(all_words):
            field_concepts.append(field_id)

    metadata = {
        "rawFactCount": len(all_facts),
        "rawFactKinds": dict(sorted(Counter(fact["kind"] for fact in all_facts).items())),
        "fieldConcepts": field_concepts,
    }
    return atoms, metadata


def _state_op_for_atom(atom_id: str) -> tuple[str | None, list[str]]:
    """Map a semantic atom to a coarse state slot + operations for ProcessModel."""
    if atom_id in {"transform.merge_user_snapshot", "guard.min_preserves_full", "guard.skip_equal_usernames",
                   "validation.require_identity", "cleanup.omit_undefined_fields"}:
        return "UserRecord", ["read", "merge", "validate", "write"]
    if atom_id == "conditional.contact_update":
        return "ContactState", ["read", "conditional_update"]
    if atom_id == "effect.reconcile_story_subscriptions":
        return "StoryVisibility", ["conditional_reconcile"]
    if atom_id == "effect.update_presence":
        return "PresenceRecord", ["merge", "write"]
    if atom_id == "effect.persist_user_record":
        return "UserStore", ["write"]
    return None, []


def build_user_update_process(
    *,
    manifest: dict[str, Any],
    side: str,  # "reference" or "legacy"
    facts: list[dict[str, Any]],
    catalog_path: str,
    provenance: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Construct a ProcessModel v0 for one implementation side."""
    config = manifest[side]
    atoms, lift_metadata = lift_user_update_atoms(facts)
    evidence_ids = {item for atom in atoms for item in atom["evidenceIds"]}

    state_ops: dict[str, dict[str, Any]] = {}
    steps: list[dict[str, Any]] = []
    for index, atom in enumerate(atoms):
        state_id, operations = _state_op_for_atom(atom["id"])
        if state_id:
            entry = state_ops.setdefault(state_id, {"operations": set(), "fields": set(), "evidence": set()})
            entry["operations"].update(operations)
            entry["evidence"].update(atom["evidenceIds"])
            if state_id == "UserRecord":
                material = set()
                for fact in facts:
                    if fact["stableId"] in atom["evidenceIds"]:
                        material |= _fact_words(fact)
                if material & {"min"} or "guard.min_preserves_full" == atom["id"]:
                    entry["fields"].add("min")
                if "username" in material or atom["id"] == "guard.skip_equal_usernames":
                    entry["fields"].add("username")
                if "contact" in material:
                    entry["fields"].add("contact")
                if material & {"id", "type"}:
                    entry["fields"].update(material & {"id", "type"})
            if state_id == "ContactState":
                entry["fields"].add("contact")
            if state_id == "StoryVisibility":
                entry["fields"].update({"story.hidden", "story.filtered", "story.subscription"})
            if state_id == "PresenceRecord":
                entry["fields"].update({"presence.status", "presence.lastActivity"})
        step_kind = "effect" if atom["id"].startswith(("effect.", "conditional.")) else (
            "guard" if atom["id"].startswith("guard.") else (
                "validation" if atom["id"].startswith("validation.") else "transform"
            )
        )
        steps.append({
            "id": f"step:{atom['id']}",
            "kind": step_kind,
            "label": atom["description"].split(";")[0].rstrip("."),
            "logicAtom": atom["id"],
            "evidenceIds": atom["evidenceIds"],
            "sequence": index + 1,
        })
    if "UserRecord" in state_ops:
        user_record_fields = {
            "min", "contact", "username", "story.hidden", "access.hash", "photo",
            "flags", "bot.info", "display.color", "emoji", "id", "type",
        }
        state_ops["UserRecord"]["fields"].update(
            field for field in lift_metadata.get("fieldConcepts", []) if field in user_record_fields
        )

    states = [
        state_record(state_id, operations=entry["operations"], fields=entry["fields"], evidence_ids=entry["evidence"])
        for state_id, entry in sorted(state_ops.items())
    ]
    evidence = []
    id_index = {fact["stableId"]: fact for fact in facts}
    for atom in atoms:
        for evidence_id in atom["evidenceIds"]:
            if evidence_id not in id_index:
                continue
            fact = id_index[evidence_id]
            evidence.append({
                "stableId": evidence_id,
                "unit": fact["unit"],
                "file": fact["file"],
                "kind": fact["kind"],
                "syntax": (fact.get("syntax") or "")[:1800],
                "name": fact.get("name") or None,
                "startLine": fact.get("startLine"),
            })
    # Stable unique evidence records; the same fact may support multiple atoms.
    unique = {}
    for item in evidence:
        unique[(item["stableId"], item["unit"])] = item
    evidence = sorted(unique.values(), key=lambda item: (item["file"], item["startLine"] or 0, item["stableId"]))

    triggers = [{
        "kind": "incoming_api_update" if side == "legacy" else "incoming_peer_updates",
        "description": "User snapshot update enters the host's user/peer update path.",
    }]
    title = manifest["title"] + (" · macOS reference" if side == "reference" else " · web legacy")
    model = process_model(
        process_id=f"process:{manifest['processKey']}:{side}",
        process_key=manifest["processKey"], title=title, platform=config["platform"], role=config["role"],
        summary=(
            "Reference macOS/Swift implementation of the user-update process." if side == "reference"
            else "Historical Telegram web/TypeScript implementation of the user-update process."
        ),
        triggers=triggers, states=states, steps=steps, atoms=atoms, evidence=evidence,
        metadata={
            **lift_metadata,
            "generatedAt": utc_now(),
            "graphCatalog": catalog_path,
            "graphProvenance": provenance,
            "seededUnits": [{"name": unit["name"], "file": unit["file"], "startLine": unit["startLine"], "endLine": unit["endLine"]} for unit in config["units"]],
            "atomVocabulary": {atom_id: definition.description for atom_id, definition in ATOMS.items()},
        },
    )
    return model
