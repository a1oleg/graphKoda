from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

import jsonschema

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from process_model_v1 import V1_SCHEMA, ROOT, validate_process_model_v1

DATA_ROOT = HERE.parents[2] / "graphKoda-data" / "process-model" / "pilots" / "user-update"
SCHEMA_PATH = HERE / "schema" / "process-model.v1.schema.json"


def load_v1(side: str) -> dict:
    return json.loads((DATA_ROOT / f"{side}.v1.process.json").read_text(encoding="utf-8"))


def edge_map(model: dict) -> dict[str, list[dict]]:
    result: dict[str, list[dict]] = {}
    for edge in model["flow"]["edges"]:
        result.setdefault(edge["source"], []).append(edge)
    return result


@unittest.skipUnless((DATA_ROOT / "reference.v1.process.json").is_file(), "v1 process-model artifacts have not been built")
class ProcessModelV1Test(unittest.TestCase):
    def setUp(self):
        self.reference = load_v1("reference")
        self.legacy = load_v1("legacy")
        self.contract = json.loads((DATA_ROOT / "portContract.v1.json").read_text(encoding="utf-8"))
        self.validator = jsonschema.Draft202012Validator(json.loads(SCHEMA_PATH.read_text(encoding="utf-8")))

    def test_generated_v1_models_match_schema_and_own_validator(self):
        for model in (self.reference, self.legacy):
            self.assertEqual(model["schema"], V1_SCHEMA)
            errors = list(self.validator.iter_errors(model))
            self.assertEqual(errors, [], errors[0].message if errors else "")
            validate_process_model_v1(model)
            ids = {node["id"] for node in model["nodes"]}
            self.assertEqual(len(ids), len(model["nodes"]))
            evidence_ids = {item["stableId"] for item in model["evidence"]}
            for node in model["nodes"]:
                if node["kind"] in {"step", "decision"}:
                    self.assertTrue(node["evidenceIds"], node["id"])
                self.assertTrue(set(node["evidenceIds"]) <= evidence_ids, node["id"])

    def test_tree_is_semantic_hierarchy_not_linear_list(self):
        for model in (self.reference, self.legacy):
            self.assertEqual(model["tree"]["id"], ROOT)
            nodes = {node["id"]: node for node in model["nodes"]}
            self.assertIn("user.update.reconcile_contact", nodes)
            self.assertEqual(nodes["user.update.reconcile_contact.contact_gate"]["parentId"], "user.update.reconcile_contact")
            self.assertEqual(nodes["user.update.reconcile_contact"]["kind"], "process")
            self.assertIn("children", model["tree"])
            self.assertGreaterEqual(len(model["flow"]["edges"]), len(model["nodes"]))

    def test_reference_has_real_min_contact_and_story_branches(self):
        edges = edge_map(self.reference)
        guard = [edge for edge in edges["user.update.guard_min"] if edge["kind"] == "BRANCH"]
        self.assertEqual(len(guard), 3)
        self.assertTrue(all(edge["target"] == "user.update.merge_snapshot" for edge in guard))
        self.assertIn("!incoming.isMin", {edge["condition"] for edge in guard})
        self.assertIn("incoming.isMin && existingUser != nil", {edge["condition"] for edge in guard})

        gate = [edge for edge in edges["user.update.reconcile_contact.contact_gate"] if edge["kind"] == "BRANCH"]
        self.assertEqual({edge["target"] for edge in gate}, {
            "user.update.reconcile_contact.story_visibility_changed", "user.update.persist_record",
        })
        self.assertIn("!incoming.isMin", {edge["condition"] for edge in gate})

        changed = [edge for edge in edges["user.update.reconcile_contact.story_visibility_changed"] if edge["kind"] == "BRANCH"]
        self.assertEqual({edge["target"] for edge in changed}, {
            "user.update.reconcile_contact.apply_story_visibility", "user.update.persist_record",
        })
        self.assertTrue(any("previousValue != updatedValue" in edge["condition"] for edge in changed))
        self.assertIn("user.update.update_presence", edges["user.update.persist_record"][0]["target"])
        self.assertEqual(self.reference["flow"]["exits"], ["user.update.exit.persisted"])

    def test_legacy_has_early_exits_validation_cleanup_and_contact_list_path(self):
        edges = edge_map(self.legacy)
        guard = [edge for edge in edges["user.update.guard_min"] if edge["kind"] == "BRANCH"]
        self.assertEqual({edge["target"] for edge in guard}, {
            "user.update.exit.no_change", "user.update.username_equal",
        })
        guard_reject = next(edge for edge in guard if edge["target"] == "user.update.exit.no_change")
        self.assertIn("!existingUser.isMin", guard_reject["condition"])

        validation = [edge for edge in edges["user.update.validate_identity"] if edge["kind"] == "BRANCH"]
        self.assertEqual({edge["target"] for edge in validation}, {
            "user.update.exit.no_change", "user.update.cleanup_undefined",
        })
        contact = [edge for edge in edges["user.update.reconcile_contact.contact_gate"] if edge["kind"] == "BRANCH"]
        self.assertEqual({edge["target"] for edge in contact}, {
            "user.update.reconcile_contact.update_contact_list", "user.update.persist_record",
        })
        self.assertEqual(set(self.legacy["flow"]["exits"]), {
            "user.update.exit.no_change", "user.update.exit.persisted",
        })
        node_ids = {node["id"] for node in self.legacy["nodes"]}
        self.assertNotIn("user.update.reconcile_contact.story_visibility_changed", node_ids)
        self.assertNotIn("user.update.update_presence", node_ids)

    def test_state_access_links_match_contracts(self):
        def access(model: dict, node_id: str) -> set[tuple[str, str]]:
            node = next(node for node in model["nodes"] if node["id"] == node_id)
            return {(item["stateId"], item["mode"]) for item in node["contract"]["stateAccess"]}

        self.assertIn(("UserStore", "read"), access(self.reference, "user.update.read_existing"))
        self.assertEqual(access(self.reference, "user.update.read_existing"), {("UserRecord", "read"), ("UserStore", "read")})
        self.assertEqual(access(self.reference, "user.update.persist_record"), {
            ("UserRecord", "write"), ("UserStore", "read"), ("UserStore", "write"),
        })
        self.assertIn(("StoryVisibility", "write"), access(self.reference, "user.update.reconcile_contact.apply_story_visibility"))
        self.assertIn(("PresenceRecord", "write"), access(self.reference, "user.update.update_presence"))
        self.assertEqual(access(self.legacy, "user.update.reconcile_contact.update_contact_list"), {
            ("ContactState", "read"), ("ContactState", "write"),
        })
        for model in (self.reference, self.legacy):
            state_map = {state["id"]: state for state in model["stateSlots"]}
            for state in state_map.values():
                self.assertIn("access", state)
                for item in state["access"]:
                    self.assertIn(item["nodeId"], {node["id"] for node in model["nodes"]})
            self.assertTrue(all(entry["access"] for entry in state_map.values()))

    def test_port_contract_proves_core_coverage_but_exposes_parity_gaps(self):
        target = self.contract["targetCoverage"]
        self.assertEqual(target["missingRequiredCoreNodeIds"], [])
        self.assertEqual(set(target["coveredRequiredCoreNodeIds"]), set(self.contract["requiredCoreNodeIds"]))
        self.assertEqual(set(target["missingReferenceParityNodeIds"]), {
            "user.update.reconcile_contact.story_visibility_changed",
            "user.update.reconcile_contact.apply_story_visibility",
            "user.update.update_presence",
        })
        self.assertIn("user.update.validate_identity", self.contract["acceptedTargetOnlyNodeIds"])
        self.assertIn("user.update.reconcile_contact.update_contact_list", self.contract["acceptedTargetOnlyNodeIds"])
        self.assertEqual(len([item for item in self.contract["acceptanceCriteria"] if item["level"] == "required-core"]), 4)
        self.assertEqual(len([item for item in self.contract["acceptanceCriteria"] if item["level"] == "reference-parity"]), 2)
        self.assertIn("full path/bisimulation equivalence", self.contract["notYet"])
        self.assertEqual(self.reference["portContract"], self.contract)

    def test_legacy_atom_fix_records_skip_equal_username_guard(self):
        legacy = json.loads((DATA_ROOT / "legacy.process.json").read_text(encoding="utf-8"))
        atom_ids = {atom["id"] for atom in legacy["logicAtoms"]}
        self.assertIn("guard.skip_equal_usernames", atom_ids)
        node = next(node for node in self.legacy["nodes"] if node["id"] == "user.update.username_equal")
        self.assertEqual(node["atom"], "guard.skip_equal_usernames")
        self.assertTrue(node["evidenceIds"])


if __name__ == "__main__":
    unittest.main()
