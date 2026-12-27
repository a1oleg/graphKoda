from __future__ import annotations

import json
import unittest
from pathlib import Path

from common_model import DEFAULT_TS_CATALOG
from extract import DEFAULT_CATALOG
from refinement import (
    DEFAULT_MAPPING,
    ProcessRepository,
    SCHEMA,
    SWIFT_UPDATE_PEERS,
    TS_UPDATE_USER,
    compare_effect_level,
    execute_effect_trace,
)


class EffectRefinementTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not DEFAULT_CATALOG.exists() or not DEFAULT_TS_CATALOG.exists():
            raise unittest.SkipTest("Swift or TS graph catalog missing")
        cls.mapping = json.loads(DEFAULT_MAPPING.read_text(encoding="utf-8"))
        cls.repo = ProcessRepository()
        cls.left = cls.repo.get("swift", SWIFT_UPDATE_PEERS)
        cls.right = cls.repo.get("typescript", TS_UPDATE_USER)
        assert cls.left is not None and cls.right is not None
        cls.report = compare_effect_level(cls.left, cls.right, cls.mapping, repo=cls.repo)

    def test_effect_closure_matches_expected_core_and_extensions(self):
        closure = self.report["effectClosure"]
        self.assertEqual(closure["shared"], [
            "conditional_contact_update", "merge_user_snapshot", "persist_user_record",
        ])
        self.assertEqual(closure["leftOnly"], [
            "reconcile_story_subscriptions", "update_presence",
        ])
        self.assertEqual(closure["rightOnly"], [])
        self.assertEqual(closure["jaccard"], 0.6)
        self.assertTrue(any(item.endswith("UpdatePeers.swift:319:0:454:1")
                            for item in closure["left"]["expanded"]))
        self.assertEqual(self.report["schema"], SCHEMA)

    def test_full_branch_policy_has_same_three_core_effects(self):
        row = next(row for row in self.report["tests"] if row["testCase"]["id"] == "allow_all_once")
        self.assertEqual(row["rightOnly"], [])
        self.assertEqual(row["leftOnly"], [
            "reconcile_story_subscriptions", "update_presence",
        ])
        self.assertEqual(row["effectSetJaccard"], 0.6)
        self.assertEqual(set(row["right"]["effectSet"]), {
            "merge_user_snapshot", "conditional_contact_update", "persist_user_record",
        })
        self.assertTrue(set(row["right"]["effectSet"]).issubset(set(row["left"]["effectSet"])))

    def test_ts_contact_branch_includes_nested_getUpdatedUser_effect(self):
        run = execute_effect_trace(
            self.right,
            {"id": "contact", "decisionPolicy": "false",
             "choices": [False, True], "loopIterations": 0},
            self.repo,
            self.mapping,
        )
        self.assertEqual(run["effectSet"], [
            "conditional_contact_update", "merge_user_snapshot", "persist_user_record",
        ])
        self.assertEqual(run["status"], "returned")

    def test_swift_effect_trace_expands_updatePeersCustom(self):
        row = next(row for row in self.report["tests"] if row["testCase"]["id"] == "allow_all_once")
        self.assertTrue(any(item.endswith("UpdatePeers.swift:319:0:454:1")
                            for item in row["left"]["expanded"]))
        self.assertIn("merge_user_snapshot", row["left"]["effectSet"])
        self.assertIn("reconcile_story_subscriptions", row["left"]["effectSet"])


if __name__ == "__main__":
    unittest.main()
