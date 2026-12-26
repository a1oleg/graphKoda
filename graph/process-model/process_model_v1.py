"""ProcessModel v1 for the user.update vertical slice.

v1 adds executable structure to the semantic atoms of v0:

* a process hierarchy (``parentId`` + nested ``tree``);
* an explicit control-flow graph with real branch conditions and exits;
* per-node input/output contracts and state-access links;
* a porting contract that compares the macOS reference structure with the
  legacy TypeScript structure at node/content level.

The structure below is a curated semantic projection of the source logic. It
does not claim to be a mechanically reconstructed Swift/TS CFG yet; every
substantive node still carries stable source evidence ids.
"""
from __future__ import annotations

from typing import Any, Iterable

from process_model import atom_ids, utc_now

V1_SCHEMA = "graphKoda.processModel.v1"
V1_VERSION = "1.0.0"
ROOT = "user.update"


def _c(inputs=(), outputs=(), pre=(), post=(), access=()):
    return {
        "inputs": list(inputs),
        "outputs": list(outputs),
        "preconditions": list(pre),
        "postconditions": list(post),
        "stateAccess": [{"nodeId": None, "stateId": state, "mode": mode} for state, mode in access],
    }


def _node(node_id, kind, title, summary, *, parent=ROOT, atom=None, sides=("reference", "legacy"),
          contract=None, patterns=None, evidence_all=False):
    return {
        "id": node_id,
        "parentId": parent,
        "kind": kind,
        "title": title,
        "summary": summary,
        "atom": atom,
        "sides": set(sides),
        "contract": contract or _c(),
        "evidencePatterns": patterns or {},
        "evidenceAll": evidence_all,
    }


_BOTH = ("reference", "legacy")
_REF = ("reference",)
_LEGACY = ("legacy",)

NODES: dict[str, dict[str, Any]] = {}


def _add(node):
    NODES[node["id"]] = node


_add(_node(
    ROOT, "process", "Apply incoming user update",
    "Root process for applying one incoming user snapshot to Telegram's user state.",
    parent=None, sides=_BOTH, evidence_all=True,
))
_add(_node(
    "user.update.entry", "entry", "Incoming user update",
    "Entry point carrying the incoming user snapshot and its user id.",
    contract=_c(inputs=["incomingSnapshot", "userId"], outputs=["incomingSnapshot", "userId"]),
))
_add(_node(
    "user.update.read_existing", "step", "Resolve existing UserRecord",
    "Read the current user record by id before applying the incoming snapshot.",
    contract=_c(
        inputs=["userId", "UserStore.byId"], outputs=["existingUser?"],
        pre=["userId identifies the user being updated"],
        post=["existingUser is the current stored record or nil"],
        access=[("UserRecord", "read"), ("UserStore", "read")],
    ),
    patterns={
        "reference": ["transaction.getPeer(user.peerId)"],
        "legacy": ["user = byId[userId]"],
    },
))
_add(_node(
    "user.update.guard_min", "decision", "Protect full user from min update",
    "Decide whether the min/full status of the incoming snapshot allows replacing the existing record.",
    atom="guard.min_preserves_full",
    contract=_c(
        inputs=["incomingSnapshot", "existingUser?"], outputs=["merge path or early no-change"],
        pre=["existingUser lookup completed"],
        post=["a min snapshot never erases existing full user data"],
        access=[("UserRecord", "read")],
    ),
))
_add(_node(
    "user.update.username_equal", "decision", "Skip equal usernames on merge",
    "Avoid writing a username field when the existing and incoming username values are deeply equal.",
    atom="guard.skip_equal_usernames", sides=_LEGACY, parent=ROOT,
    contract=_c(
        inputs=["existingUser.usernames", "incomingSnapshot.usernames"], outputs=["omitUsernames flag"],
        post=["usernames are omitted from the update when deep-equal; otherwise kept"],
        access=[("UserRecord", "read")],
    ),
    patterns={"legacy": ["areDeepEqual(user?.usernames"]},
))
_add(_node(
    "user.update.merge_snapshot", "step", "Merge incoming snapshot with UserRecord",
    "Build the merged record from the existing user and the incoming snapshot.",
    atom="transform.merge_user_snapshot",
    contract=_c(
        inputs=["existingUser?", "incomingSnapshot"], outputs=["mergedUser"],
        pre=["the min/full guard allows this update"],
        post=["existing and incoming fields are merged; fields omitted by the update remain represented"],
        access=[("UserRecord", "read")],
    ),
))
_add(_node(
    "user.update.validate_identity", "decision", "Require resulting id and type",
    "Reject the update when normalization removes the user's id or type.",
    atom="validation.require_identity", sides=_LEGACY,
    contract=_c(
        inputs=["mergedUser"], outputs=["valid identity / invalid update"],
        post=["missing id or type rejects the whole user update"],
    ),
))
_add(_node(
    "user.update.cleanup_undefined", "step", "Omit undefined fields",
    "Remove undefined optional fields from the normalized user record.",
    atom="cleanup.omit_undefined_fields", sides=_LEGACY,
    contract=_c(
        inputs=["mergedUser"], outputs=["normalizedUser"],
        post=["undefined fields are omitted from the stored value"],
    ),
))
_add(_node(
    "user.update.reconcile_contact", "process", "Reconcile contact-related effects",
    "Contact-gated subprocess: contact list in legacy, story visibility in macOS.",
    atom="conditional.contact_update",
    contract=_c(
        inputs=["incomingSnapshot", "mergedUser"], outputs=["ContactState' or StoryVisibility'"],
        post=["contact side effects happen only through this subprocess"],
    ),
))
_add(_node(
    "user.update.reconcile_contact.contact_gate", "decision", "Is an authoritative contact signal present?",
    "Reference gates contact effects on non-min updates; legacy gates on the presence of the isContact key.",
    parent="user.update.reconcile_contact", atom="conditional.contact_update",
    contract=_c(
        inputs=["incomingSnapshot"], outputs=["contactSignalAllowed"],
        post=["contact side effects are entered only when the gate is true"],
        access=[("ContactState", "read")],
    ),
    patterns={"reference": ["if !isMin"], "legacy": ["isContact' in userUpdate"]},
))
_add(_node(
    "user.update.reconcile_contact.update_contact_list", "step", "Update contact-list userIds",
    "Add or remove the user id in contactList.userIds when an isContact key is present.",
    parent="user.update.reconcile_contact", sides=_LEGACY, atom="conditional.contact_update",
    contract=_c(
        inputs=["incoming contact flag", "ContactState.userIds"], outputs=["ContactState'"],
        pre=["contact gate is true"],
        post=["add/remove the id; unchanged state is returned when no effective change remains"],
        access=[("ContactState", "read"), ("ContactState", "write")],
    ),
    patterns={"legacy": ["updateContactList(global", "addedContactUserIds.push", "removedContactUserIds.add"]},
))
_add(_node(
    "user.update.reconcile_contact.story_visibility_changed", "decision", "Did contact-driven story visibility change?",
    "Check whether shouldKeepUserStoriesInFeed changed between old and new contact values and storiesHidden is known.",
    parent="user.update.reconcile_contact", sides=_REF, atom="effect.reconcile_story_subscriptions",
    contract=_c(
        inputs=["existingUser", "incoming contact signal"], outputs=["reconcileSubscriptions?"],
        post=["checks previousValue != updatedValue and storiesHidden availability"],
        access=[("ContactState", "read"), ("StoryVisibility", "read")],
    ),
    patterns={"reference": ["previousValue != updatedValue"]},
))
_add(_node(
    "user.update.reconcile_contact.apply_story_visibility", "step", "Apply story visibility to subscriptions",
    "Add or remove the peer id from hidden/filtered story subscriptions depending on visibility and storiesHidden.",
    parent="user.update.reconcile_contact", sides=_REF, atom="effect.reconcile_story_subscriptions",
    contract=_c(
        inputs=["user.storiesHidden", "shouldKeepUserStoriesInFeed"], outputs=["StoryVisibility'"],
        pre=["story visibility changed and storiesHidden is known"],
        post=["hidden/filtered subscription sets are updated for the peer id"],
        access=[("StoryVisibility", "write")],
    ),
    patterns={"reference": ["replaceAllStorySubscriptions"]},
))
_add(_node(
    "user.update.persist_record", "step", "Persist merged user record",
    "Write the accepted/merged user into the user store.",
    atom="effect.persist_user_record",
    contract=_c(
        inputs=["mergedUser", "UserStore"], outputs=["UserStore'"],
        pre=["a valid merged user reached persistence"],
        post=["reference writes through transaction.updatePeersInternal; legacy returns a new global.users.byId"],
        access=[("UserRecord", "write"), ("UserStore", "read"), ("UserStore", "write")],
    ),
))
_add(_node(
    "user.update.update_presence", "step", "Update peer presences",
    "Merge and persist presence/status updates after the user records have been written.",
    atom="effect.update_presence", sides=_REF,
    contract=_c(
        inputs=["peerPresences users"], outputs=["PresenceRecord'"],
        post=["presence data is updated after user persistence"],
        access=[("PresenceRecord", "write")],
    ),
))
_add(_node(
    "user.update.exit.no_change", "exit", "Return unchanged state",
    "Terminal for the legacy early-return guards.",
    sides=_LEGACY,
    contract=_c(post=["the original global state is returned; no contact list or users.byId write"]),
))
_add(_node(
    "user.update.exit.persisted", "exit", "Return updated state",
    "Terminal after the merged user (and reference presence) has been persisted.",
    contract=_c(post=["the resulting store with the merged user is returned to the caller"]),
))


def _edge(edge_id, source, target, *, kind="NEXT", condition=None, label=""):
    return {"id": edge_id, "source": source, "target": target, "kind": kind,
            "condition": condition, "label": label}


REFERENCE_EDGES = [
    _edge("user.update.reference.e01", "user.update.entry", "user.update.read_existing", label="next"),
    _edge("user.update.reference.e02", "user.update.read_existing", "user.update.guard_min", label="next"),
    _edge("user.update.reference.e03", "user.update.guard_min", "user.update.merge_snapshot",
          kind="BRANCH", condition="!incoming.isMin",
          label="full snapshot: replace the record from the incoming snapshot"),
    _edge("user.update.reference.e04", "user.update.guard_min", "user.update.merge_snapshot",
          kind="BRANCH", condition="incoming.isMin && existingUser != nil",
          label="min snapshot: merge while preserving existing full fields"),
    _edge("user.update.reference.e05", "user.update.guard_min", "user.update.merge_snapshot",
          kind="BRANCH", condition="incoming.isMin && existingUser == nil",
          label="min snapshot without existing record: create from incoming"),
    _edge("user.update.reference.e06", "user.update.merge_snapshot", "user.update.reconcile_contact.contact_gate",
          label="next: contact/story side-effect gate"),
    _edge("user.update.reference.e07", "user.update.reconcile_contact.contact_gate",
          "user.update.reconcile_contact.story_visibility_changed",
          kind="BRANCH", condition="!incoming.isMin", label="authoritative contact signal present"),
    _edge("user.update.reference.e08", "user.update.reconcile_contact.contact_gate", "user.update.persist_record",
          kind="BRANCH", condition="incoming.isMin", label="min update: skip contact/story effects"),
    _edge("user.update.reference.e09", "user.update.reconcile_contact.story_visibility_changed",
          "user.update.reconcile_contact.apply_story_visibility",
          kind="BRANCH", condition="previousValue != updatedValue && user.storiesHidden != nil",
          label="story visibility changed"),
    _edge("user.update.reference.e10", "user.update.reconcile_contact.story_visibility_changed",
          "user.update.persist_record", kind="BRANCH",
          condition="previousValue == updatedValue || user.storiesHidden == nil",
          label="no subscription change"),
    _edge("user.update.reference.e11", "user.update.reconcile_contact.apply_story_visibility",
          "user.update.persist_record", label="next"),
    _edge("user.update.reference.e12", "user.update.persist_record", "user.update.update_presence", label="next"),
    _edge("user.update.reference.e13", "user.update.update_presence", "user.update.exit.persisted", label="next"),
]

LEGACY_EDGES = [
    _edge("user.update.legacy.e01", "user.update.entry", "user.update.read_existing", label="next"),
    _edge("user.update.legacy.e02", "user.update.read_existing", "user.update.guard_min", label="next"),
    _edge("user.update.legacy.e03", "user.update.guard_min", "user.update.exit.no_change",
          kind="BRANCH", condition="incoming.isMin && existingUser && !existingUser.isMin",
          label="reject min downgrade: getUpdatedUser returns undefined; updateUser returns global"),
    _edge("user.update.legacy.e04", "user.update.guard_min", "user.update.username_equal",
          kind="BRANCH", condition="!(incoming.isMin && existingUser && !existingUser.isMin)", label="continue"),
    _edge("user.update.legacy.e05", "user.update.username_equal", "user.update.merge_snapshot",
          kind="BRANCH", condition="deepEqual(existingUser?.usernames, incoming.usernames)",
          label="omit usernames from the incoming update"),
    _edge("user.update.legacy.e06", "user.update.username_equal", "user.update.merge_snapshot",
          kind="BRANCH", condition="!deepEqual(existingUser?.usernames, incoming.usernames)",
          label="keep incoming usernames"),
    _edge("user.update.legacy.e07", "user.update.merge_snapshot", "user.update.validate_identity", label="next"),
    _edge("user.update.legacy.e08", "user.update.validate_identity", "user.update.exit.no_change",
          kind="BRANCH", condition="!mergedUser.id || !mergedUser.type",
          label="reject invalid record: getUpdatedUser returns undefined; updateUser returns global"),
    _edge("user.update.legacy.e09", "user.update.validate_identity", "user.update.cleanup_undefined",
          kind="BRANCH", condition="mergedUser.id && mergedUser.type", label="identity valid"),
    _edge("user.update.legacy.e10", "user.update.cleanup_undefined",
          "user.update.reconcile_contact.contact_gate", label="next"),
    _edge("user.update.legacy.e11", "user.update.reconcile_contact.contact_gate",
          "user.update.reconcile_contact.update_contact_list", kind="BRANCH",
          condition="'isContact' in incoming", label="contact key present"),
    _edge("user.update.legacy.e12", "user.update.reconcile_contact.contact_gate", "user.update.persist_record",
          kind="BRANCH", condition="!('isContact' in incoming)", label="no contact change requested"),
    _edge("user.update.legacy.e13", "user.update.reconcile_contact.update_contact_list",
          "user.update.persist_record", label="next"),
    _edge("user.update.legacy.e14", "user.update.persist_record", "user.update.exit.persisted", label="next"),
]

FLOW_EDGES = {"reference": REFERENCE_EDGES, "legacy": LEGACY_EDGES}

ROOT_CONTRACTS = {
    "reference": {
        "inputs": [
            {"name": "userId", "type": "UserId", "description": "id of the user whose record is updated"},
            {"name": "incomingSnapshot", "type": "Api.User (full or min)", "description": "incoming user snapshot from an accumulated peer update"},
            {"name": "UserStore", "type": "Transaction peer store", "description": "current user/peer records"},
        ],
        "outputs": [
            {"name": "UserStore'", "type": "updated store", "description": "merged users persisted through the transaction"},
            {"name": "StoryVisibility'", "type": "hidden/filtered subscription sets", "description": "reconciled when a contact signal changes story visibility"},
            {"name": "PresenceRecord'", "type": "presence map", "description": "updated from peerPresences after user persistence"},
        ],
        "preconditions": ["incoming peer update contains a user-bearing snapshot", "transaction has readable current peers"],
        "postconditions": [
            "a full incoming snapshot replaces the previous record in TelegramUser.merge",
            "a min incoming snapshot never downgrades an existing full user; preserved fields remain represented while min fields merge",
            "a non-min incoming snapshot with contact signal enters _internal_updatePeerIsContact and may reconcile story subscriptions",
            "merged users are written by transaction.updatePeersInternal before presence update",
            "presence update runs after user merging/persistence",
        ],
        "invariants": [
            "min snapshot does not erase existing full user fields",
            "story visibility changes are derived from old/new shouldKeepUserStoriesInFeed and storiesHidden",
            "no persistence of an unmerged user record",
        ],
    },
    "legacy": {
        "inputs": [
            {"name": "userId", "type": "string", "description": "id of the user in users.byId"},
            {"name": "userUpdate", "type": "Partial<ApiUser>", "description": "incoming partial user object"},
            {"name": "global", "type": "GlobalState", "description": "current reducer state with users.byId and optional contactList"},
        ],
        "outputs": [
            {"name": "global'", "type": "GlobalState", "description": "new state with replaced users.byId and optionally contactList.userIds, or the original global"},
        ],
        "preconditions": ["the reducer receives a user update with a target userId", "users.byId is readable"],
        "postconditions": [
            "if getUpdatedUser returns undefined, updateUser returns the original global unchanged",
            "merge spreads the existing user then omit(userUpdate, omitProps); deep-equal usernames are omitted",
            "omitUndefined removes undefined fields before persistence",
            "contact list is updated iff isContact is a key of userUpdate",
            "replaceUsers stores the newly built users.byId map",
        ],
        "invariants": [
            "existing users.byId entries are preserved in the replaced map",
            "invalid identity or min-downgrade rejection causes no writes",
            "contact list only changes through the explicit isContact gate",
        ],
    },
}


def _fact_to_evidence(fact: dict[str, Any]) -> dict[str, Any]:
    return {
        "stableId": fact["stableId"], "unit": fact.get("unit"), "file": fact.get("file"),
        "kind": fact.get("kind"), "syntax": (fact.get("syntax") or "")[:1800],
        "name": fact.get("name") or None, "startLine": fact.get("startLine"),
    }


def _tree(nodes: list[dict[str, Any]]) -> dict[str, Any]:
    by_parent: dict[str | None, list[dict[str, Any]]] = {}
    for node in nodes:
        by_parent.setdefault(node["parentId"], []).append(node)

    def walk(node_id: str) -> dict[str, Any]:
        children = sorted(by_parent.get(node_id, []), key=lambda item: item["id"])
        return {"id": node_id, "children": [walk(child["id"]) for child in children]}

    return walk(ROOT)


def _node_evidence(node_def: dict[str, Any], side: str, atom_evidence: dict[str, list[str]],
                   raw_facts: list[dict[str, Any]]) -> list[str]:
    ids: set[str] = set()
    if node_def["evidenceAll"]:
        for values in atom_evidence.values():
            ids.update(values)
    elif node_def.get("atom"):
        ids.update(atom_evidence.get(node_def["atom"], []))
    for pattern in node_def.get("evidencePatterns", {}).get(side, []):
        for fact in raw_facts:
            text = " ".join(str(part) for part in (fact.get("syntax"), fact.get("name")) if part)
            if pattern in text:
                ids.add(fact["stableId"])
    return sorted(ids)


def build_user_update_v1(
    side: str, v0_model: dict[str, Any], raw_facts: list[dict[str, Any]],
) -> dict[str, Any]:
    if side not in {"reference", "legacy"}:
        raise ValueError(f"Unknown user.update side: {side}")
    atom_evidence = {atom["id"]: atom.get("evidenceIds", []) for atom in v0_model["logicAtoms"]}
    v0_evidence = {item["stableId"]: item for item in v0_model["evidence"]}
    all_facts = {fact["stableId"]: fact for fact in raw_facts}
    nodes: list[dict[str, Any]] = []
    used_ids: set[str] = set()
    for node_def in NODES.values():
        if side not in node_def["sides"]:
            continue
        evidence_ids = _node_evidence(node_def, side, atom_evidence, raw_facts)
        used_ids.update(evidence_ids)
        contract = {
            key: ([
                {**item, "nodeId": node_def["id"]} if key == "stateAccess" else item
                for item in value
            ] if key == "stateAccess" else value)
            for key, value in node_def["contract"].items()
        }
        nodes.append({
            "id": node_def["id"], "parentId": node_def["parentId"], "kind": node_def["kind"],
            "title": node_def["title"], "summary": node_def["summary"], "atom": node_def["atom"],
            "evidenceIds": evidence_ids, "contract": contract,
        })
    edges = [dict(edge) for edge in FLOW_EDGES[side]]

    state_access: dict[str, list[dict[str, str]]] = {}
    for node in nodes:
        for access in node["contract"]["stateAccess"]:
            state_access.setdefault(access["stateId"], []).append({
                "nodeId": access["nodeId"], "mode": access["mode"],
            })
    state_slots = []
    for state in v0_model.get("states", []):
        access = sorted(state_access.get(state["id"], []), key=lambda item: (item["nodeId"], item["mode"]))
        state_slots.append({
            "id": state["id"], "operations": state.get("operations", []), "fields": state.get("fields", []),
            "evidenceIds": state.get("evidenceIds", []), "access": access,
        })
    known_states = {state["id"] for state in state_slots}
    unknown_states = sorted(set(state_access) - known_states)
    if unknown_states:
        raise ValueError(f"{side}: stateAccess references unknown states: {unknown_states}")

    evidence = {}
    for evidence_id in sorted(used_ids):
        if evidence_id in v0_evidence:
            evidence[evidence_id] = dict(v0_evidence[evidence_id])
        elif evidence_id in all_facts:
            evidence[evidence_id] = _fact_to_evidence(all_facts[evidence_id])
        else:
            raise ValueError(f"{side}: evidence id not found: {evidence_id}")

    model = {
        "schema": V1_SCHEMA,
        "modelVersion": V1_VERSION,
        "id": f"process:user.update:{side}:v1",
        "processKey": "user.update",
        "platform": v0_model["platform"],
        "role": v0_model["role"],
        "title": v0_model["title"],
        "summary": v0_model.get("summary", ""),
        "triggers": [
            {**trigger, "id": f"user.update.trigger.{side}"}
            for trigger in v0_model.get("triggers", [])
        ],
        "contract": ROOT_CONTRACTS[side],
        "tree": _tree(nodes),
        "nodes": nodes,
        "flow": {
            "entry": "user.update.entry",
            "exits": sorted(node["id"] for node in nodes if node["kind"] == "exit"),
            "edges": edges,
        },
        "stateSlots": state_slots,
        "evidence": [evidence[evidence_id] for evidence_id in sorted(evidence)],
        "metadata": {
            "generatedAt": utc_now(),
            "sourceV0": {
                "id": v0_model["id"],
                "atomIds": sorted(atom_evidence),
                "notes": "v1 structure is a curated semantic projection of the v0 source-backed facts; not a mechanically reconstructed AST CFG.",
            },
            "treeBasis": "parentId is semantic decomposition (process/subprocess/step), not a function call tree.",
        },
    }
    validate_process_model_v1(model)
    return model


def _port_contract(reference: dict[str, Any], legacy: dict[str, Any], v0_alignment: dict[str, Any]) -> dict[str, Any]:
    reference_ids = {node["id"] for node in reference["nodes"] if node["kind"] not in {"process"}}
    legacy_ids = {node["id"] for node in legacy["nodes"] if node["kind"] not in {"process"}}
    required = [
        "user.update.guard_min", "user.update.merge_snapshot",
        "user.update.reconcile_contact", "user.update.persist_record",
    ]
    reference_parity_nodes = sorted(reference_ids - legacy_ids)
    accepted_target_only = sorted(legacy_ids - reference_ids)
    # reconcile_contact is a process container; the legacy implementation says
    # the same thing via its contact_gate child. Core coverage is defined by
    # concrete executable nodes, while container coverage is recorded too.
    covered_core = []
    for node_id in required:
        if node_id == "user.update.reconcile_contact":
            ok = "user.update.reconcile_contact.contact_gate" in legacy_ids
        else:
            ok = node_id in legacy_ids
        if ok:
            covered_core.append(node_id)
    acceptance = [
        {"id": "acceptance.core.min_preserves_full", "level": "required-core", "atom": "guard.min_preserves_full",
         "nodes": ["user.update.guard_min", "user.update.merge_snapshot"],
         "statement": "A min incoming snapshot must not downgrade an existing full record."},
        {"id": "acceptance.core.merge_user_snapshot", "level": "required-core", "atom": "transform.merge_user_snapshot",
         "nodes": ["user.update.merge_snapshot"],
         "statement": "Incoming fields merge with existing record data while unmentioned fields remain represented."},
        {"id": "acceptance.core.contact_update", "level": "required-core", "atom": "conditional.contact_update",
         "nodes": ["user.update.reconcile_contact", "user.update.reconcile_contact.contact_gate"],
         "statement": "Contact-related state changes only through the explicit contact gate."},
        {"id": "acceptance.core.persist_user_record", "level": "required-core", "atom": "effect.persist_user_record",
         "nodes": ["user.update.persist_record"],
         "statement": "The accepted/merged user record is persisted to the user store."},
        {"id": "acceptance.parity.story_visibility", "level": "reference-parity", "atom": "effect.reconcile_story_subscriptions",
         "nodes": ["user.update.reconcile_contact.story_visibility_changed", "user.update.reconcile_contact.apply_story_visibility"],
         "statement": "Contact change reconciles hidden/filtered story subscriptions when visibility changed and storiesHidden is known."},
        {"id": "acceptance.parity.presence", "level": "reference-parity", "atom": "effect.update_presence",
         "nodes": ["user.update.update_presence"],
         "statement": "Presence/status updates are applied after members/user records are persisted."},
    ]
    return {
        "sourcePlatform": reference["platform"],
        "targetPlatform": legacy["platform"],
        "comparisonLevel": "node-and-contract-coverage",
        "notYet": ["full path/bisimulation equivalence", "automatic CFG extraction from Swift/TS AST"],
        "requiredCoreNodeIds": required,
        "referenceParityNodeIds": reference_parity_nodes,
        "acceptedTargetOnlyNodeIds": accepted_target_only,
        "targetCoverage": {
            "coveredRequiredCoreNodeIds": covered_core,
            "missingRequiredCoreNodeIds": sorted(set(required) - set(covered_core)),
            "missingReferenceParityNodeIds": reference_parity_nodes,
        },
        "acceptanceCriteria": acceptance,
        "v0Alignment": {
            "requiredCoreAtoms": v0_alignment.get("requiredCore", {}).get("atoms", []),
            "converged": v0_alignment.get("requiredCore", {}).get("converged"),
            "allAtomsJaccard": v0_alignment.get("scores", {}).get("allAtomsJaccard"),
        },
    }


def validate_process_model_v1(model: dict[str, Any]) -> None:
    if model.get("schema") != V1_SCHEMA:
        raise ValueError(f"Unexpected v1 schema: {model.get('schema')}")
    nodes = model.get("nodes", [])
    ids = [node["id"] for node in nodes]
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate v1 node ids")
    by_id = {node["id"]: node for node in nodes}
    roots = [node for node in nodes if node.get("parentId") is None]
    if len(roots) != 1 or roots[0]["id"] != ROOT:
        raise ValueError("v1 model must have exactly one root process")
    for node in nodes:
        parent = node.get("parentId")
        if parent is not None and parent not in by_id:
            raise ValueError(f"Missing parent {parent} for {node['id']}")
        if node["kind"] in {"step", "decision"} and not node.get("evidenceIds"):
            raise ValueError(f"Semantic node lacks evidence: {node['id']}")
        if node["kind"] not in {"process", "step", "decision", "entry", "exit"}:
            raise ValueError(f"Unknown node kind: {node['kind']}")
        if node.get("atom") and node["atom"] not in model["metadata"]["sourceV0"]["atomIds"]:
            raise ValueError(f"Node references unknown v0 atom: {node['atom']}")
    children: dict[str, list[str]] = {node_id: [] for node_id in ids}
    for node in nodes:
        if node.get("parentId") is not None:
            children[node["parentId"]].append(node["id"])
    visited: set[str] = set()
    stack = [ROOT]
    while stack:
        current = stack.pop()
        if current in visited:
            raise ValueError("v1 process tree contains a cycle")
        visited.add(current)
        stack.extend(children.get(current, []))
    if visited != set(ids):
        raise ValueError("v1 process tree is disconnected")
    def flatten(tree):
        result = {tree["id"]}
        for child in tree.get("children", []):
            result |= flatten(child)
        return result
    if flatten(model.get("tree", {})) != set(ids):
        raise ValueError("v1 nested tree does not match nodes/parentIds")

    flow = model.get("flow", {})
    if flow.get("entry") not in by_id:
        raise ValueError("v1 flow entry is not a node")
    edge_ids = [edge["id"] for edge in flow.get("edges", [])]
    if len(edge_ids) != len(set(edge_ids)):
        raise ValueError("Duplicate v1 flow edge ids")
    for edge in flow.get("edges", []):
        if edge["source"] not in by_id or edge["target"] not in by_id:
            raise ValueError(f"Flow edge has unknown endpoint: {edge['id']}")
        if edge["kind"] not in {"NEXT", "BRANCH"}:
            raise ValueError(f"Unknown flow edge kind: {edge['kind']}")
    for exit_id in flow.get("exits", []):
        if exit_id not in by_id or by_id[exit_id]["kind"] != "exit":
            raise ValueError(f"Unknown flow exit: {exit_id}")
    for node in nodes:
        if node["kind"] in {"entry", "process"} and node["id"] in {edge["target"] for edge in flow["edges"]}:
            raise ValueError(f"Non-executable node is a flow target: {node['id']}")
    state_ids = {state["id"] for state in model.get("stateSlots", [])}
    for node in nodes:
        for access in node.get("contract", {}).get("stateAccess", []):
            if access.get("stateId") not in state_ids:
                raise ValueError(f"Unknown state access {access.get('stateId')} in {node['id']}")
    evidence_ids = {item["stableId"] for item in model.get("evidence", [])}
    for node in nodes:
        missing = set(node.get("evidenceIds", [])) - evidence_ids
        if missing:
            raise ValueError(f"Node evidence not in model evidence: {node['id']}")


def build_user_update_v1_set(
    reference_v0: dict[str, Any], legacy_v0: dict[str, Any],
    alignment: dict[str, Any], raw_facts_by_side: dict[str, list[dict[str, Any]]],
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    reference = build_user_update_v1("reference", reference_v0, raw_facts_by_side["reference"])
    legacy = build_user_update_v1("legacy", legacy_v0, raw_facts_by_side["legacy"])
    contract = _port_contract(reference, legacy, alignment)
    reference["portContract"] = contract
    validate_process_model_v1(reference)
    validate_process_model_v1(legacy)
    return reference, legacy, contract
