from __future__ import annotations

import json
import unittest
from pathlib import Path

from architecture_extract import (
    EXTRACTOR_VERSION,
    SCHEMA,
    VOCABULARY,
    _read_root_metadata,
    extract_architecture,
)
from common_model import DEFAULT_TS_CATALOG, extract_ts_process, swift_to_common
from extract import DEFAULT_CATALOG, extract_process
from refinement import DEFAULT_MAPPING

SWIFT_UPDATE_PEERS = "submodules/telegram-ios/submodules/TelegramCore/Sources/UpdatePeers.swift:142:0:222:1"
TS_UPDATE_USER = "src/global/reducers/users.ts:65:7:81:1"


class ArchitectureExtractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not DEFAULT_CATALOG.exists() or not DEFAULT_TS_CATALOG.exists():
            raise unittest.SkipTest("Swift or TS graph catalog missing")
        cls.mapping = json.loads(DEFAULT_MAPPING.read_text(encoding="utf-8"))
        cls.ts_process = extract_ts_process(Path(DEFAULT_TS_CATALOG), function_id=TS_UPDATE_USER)
        cls.swift_process = swift_to_common(
            extract_process(Path(DEFAULT_CATALOG), function_id=SWIFT_UPDATE_PEERS)
        )
        cls.ts = extract_architecture(
            cls.ts_process,
            root_metadata=_read_root_metadata(Path(DEFAULT_TS_CATALOG), TS_UPDATE_USER),
            mapping=cls.mapping,
        )
        cls.swift = extract_architecture(
            cls.swift_process,
            root_metadata=_read_root_metadata(Path(DEFAULT_CATALOG), SWIFT_UPDATE_PEERS),
            mapping=cls.mapping,
        )

    def test_ts_architecture_has_all_seven_projection_kinds(self):
        arch = self.ts
        self.assertEqual(arch["schema"], SCHEMA)
        self.assertEqual(arch["vocabulary"], VOCABULARY)
        self.assertEqual(arch["diagnostics"]["extractorVersion"], EXTRACTOR_VERSION)
        self.assertEqual(arch["diagnostics"]["nodesByKind"], {
            "contract": 1, "dependency": 3, "effect": 3, "event": 1,
            "lifecycle": 1, "process": 1, "state": 4,
        })
        self.assertEqual(arch["diagnostics"]["nodeCount"], 14)
        self.assertEqual(arch["diagnostics"]["edgeCount"], 13)
        effects = {n["label"] for n in arch["nodes"] if n["kind"] == "effect"}
        self.assertEqual(effects, {
            "merge_user_snapshot", "conditional_contact_update", "persist_user_record",
        })
        deps = {n["label"] for n in arch["nodes"] if n["kind"] == "dependency"}
        self.assertEqual(deps, {"getUpdatedUser", "updateContactList", "replaceUsers"})

    def test_swift_architecture_has_shared_effects_and_swift_extensions(self):
        arch = self.swift
        self.assertEqual(arch["language"], "swift")
        effects = {n["label"] for n in arch["nodes"] if n["kind"] == "effect"}
        self.assertEqual(effects, {
            "merge_user_snapshot", "conditional_contact_update", "persist_user_record",
            "reconcile_story_subscriptions", "update_presence",
        })
        self.assertEqual(arch["diagnostics"]["nodesByKind"]["state"], 3)
        self.assertEqual(arch["diagnostics"]["nodesByKind"]["dependency"], 8)
        self.assertEqual(arch["diagnostics"]["nodeCount"], 20)
        self.assertEqual(arch["diagnostics"]["edgeCount"], 19)

    def test_architecture_edges_are_referential_and_evidence_carrying(self):
        for arch in (self.ts, self.swift):
            ids = {node["id"] for node in arch["nodes"]}
            self.assertEqual(arch["diagnostics"]["nodeCount"], len(arch["nodes"]))
            self.assertEqual(arch["diagnostics"]["edgeCount"], len(arch["edges"]))
            for node in arch["nodes"]:
                self.assertTrue(node["evidence"], f"node without evidence: {node['id']}")
                self.assertIn(node["kind"], VOCABULARY)
            for edge in arch["edges"]:
                self.assertIn(edge["from"], ids)
                self.assertIn(edge["to"], ids)
                self.assertTrue(edge["evidence"])
            event = next(n for n in arch["nodes"] if n["kind"] == "event")
            process = next(n for n in arch["nodes"] if n["kind"] == "process")
            self.assertTrue(any(
                e["from"] == event["id"] and e["to"] == process["id"] and e["type"] == "TRIGGERS"
                for e in arch["edges"]
            ))

    def test_effect_extractor_is_optional_negative_control(self):
        arch = extract_architecture(
            self.ts_process,
            root_metadata=_read_root_metadata(Path(DEFAULT_TS_CATALOG), TS_UPDATE_USER),
            mapping=None,
        )
        self.assertEqual(arch["diagnostics"]["nodesByKind"]["effect"], 0)
        self.assertEqual(arch["diagnostics"]["warnings"], [
            "effect mapping not supplied: Effect nodes omitted",
        ])


if __name__ == "__main__":
    unittest.main()
