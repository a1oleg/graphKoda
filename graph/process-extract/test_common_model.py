from __future__ import annotations

import unittest
from pathlib import Path

from common_model import (
    DEFAULT_TS_CATALOG,
    SCHEMA,
    common_summary,
    extract_ts_process,
    swift_to_common,
)
from extract import DEFAULT_CATALOG, extract_process

SWIFT_UPDATE_PEERS = "submodules/telegram-ios/submodules/TelegramCore/Sources/UpdatePeers.swift:142:0:222:1"
TS_UPDATE_USER = "src/global/reducers/users.ts:65:7:81:1"


class CommonProcessModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not DEFAULT_CATALOG.exists() or not DEFAULT_TS_CATALOG.exists():
            raise unittest.SkipTest("Swift or TS graph catalog missing")
        cls.swift = swift_to_common(
            extract_process(Path(DEFAULT_CATALOG), function_id=SWIFT_UPDATE_PEERS)
        )
        cls.ts = extract_ts_process(Path(DEFAULT_TS_CATALOG), function_id=TS_UPDATE_USER)

    def test_swift_lowers_to_common_vocabulary(self):
        process = self.swift
        self.assertEqual(process["schema"], SCHEMA)
        self.assertEqual(process["language"], "swift")
        self.assertEqual(process["root"]["kind"], "entry")
        summary = common_summary(process)
        self.assertEqual(summary["nodeCount"], 46)
        self.assertEqual(summary["flowCount"], 59)
        self.assertEqual(summary["nodesByKind"], {
            "action": 17, "boundary": 6, "callback": 2, "decision": 16,
            "entry": 1, "loop": 3, "return": 1,
        })
        self.assertEqual(summary["callCount"], 12)
        self.assertEqual(summary["expressionEdgeCount"], 3)

    def test_ts_lowers_to_same_common_vocabulary(self):
        process = self.ts
        self.assertEqual(process["schema"], SCHEMA)
        self.assertEqual(process["language"], "typescript")
        self.assertEqual(process["root"]["kind"], "entry")
        summary = common_summary(process)
        self.assertEqual(summary["nodeCount"], 13)
        self.assertEqual(summary["flowCount"], 10)
        self.assertEqual(summary["nodesByKind"], {
            "action": 8, "decision": 2, "entry": 1, "return": 2,
        })
        self.assertEqual(summary["callCount"], 3)
        self.assertEqual(
            {call["targetName"] for call in process["calls"]},
            {"getUpdatedUser", "updateContactList", "replaceUsers"},
        )
        self.assertEqual(process["diagnostics"]["entrySeedIds"], [
            "src/global/reducers/users.ts:66:10:66:14",
        ])

    def test_common_graph_is_referentially_closed(self):
        for process in (self.swift, self.ts):
            node_ids = {node["id"] for node in process["nodes"]}
            self.assertIn(process["root"]["id"], node_ids)
            for edge in process["flow"]:
                self.assertIn(edge["from"], node_ids)
                self.assertIn(edge["to"], node_ids)
            for call in process["calls"]:
                self.assertIn(call["activityId"], node_ids)
            for access in process["stateAccess"]:
                self.assertIn(access["activityId"], node_ids)
            self.assertTrue({edge["kind"] for edge in process["flow"]} <= {
                "next", "true", "false", "case", "default", "catch", "defer", "callback",
            })

    def test_common_schema_can_hold_both_languages_side_by_side(self):
        self.assertEqual(self.swift["schema"], self.ts["schema"])
        self.assertTrue({"decision", "action", "return", "entry"}.issubset(
            {node["kind"] for node in self.swift["nodes"]}
        ))
        self.assertTrue({"decision", "action", "return", "entry"}.issubset(
            {node["kind"] for node in self.ts["nodes"]}
        ))
        self.assertIn("true", {edge["kind"] for edge in self.swift["flow"]})
        self.assertIn("false", {edge["kind"] for edge in self.ts["flow"]})


if __name__ == "__main__":
    unittest.main()
