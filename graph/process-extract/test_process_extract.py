from __future__ import annotations

import unittest
from pathlib import Path

from extract import DEFAULT_CATALOG, extract_process, list_functions


class SwiftProcessExtractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not DEFAULT_CATALOG.exists():
            raise unittest.SkipTest(f"Swift catalog missing: {DEFAULT_CATALOG}")
        cls.process = extract_process(Path(DEFAULT_CATALOG), name="updatePeersCustom")

    def test_extracts_cfg_and_inline_callback_bodies(self):
        process = self.process
        self.assertEqual(process["schema"], "graphKoda.swiftProcess.v1")
        self.assertEqual(process["root"]["name"], "updatePeersCustom")
        self.assertTrue(process["parameters"])
        self.assertEqual(len(process["entryEventIds"]), 1)
        diagnostics = process["diagnostics"]
        self.assertEqual(diagnostics["eventCount"], 69)
        self.assertEqual(diagnostics["edgeCount"], 121)
        self.assertEqual(diagnostics["callCount"], 30)
        self.assertEqual(diagnostics["callsWithTargets"], 22)
        self.assertEqual(diagnostics["nestedCallCount"], 4)
        self.assertEqual(diagnostics["nestedCallsWithTargets"], 4)
        self.assertEqual(diagnostics["branchCount"], 28)
        self.assertEqual(diagnostics["closureCount"], 3)
        self.assertEqual(diagnostics["edgesByKind"]["CALLBACK_ARGUMENT"], 3)
        self.assertEqual(diagnostics["eventsByKind"]["closure"], 3)

    def test_call_targets_keep_graph_relation_provenance(self):
        calls = {
            event["name"]: event
            for event in self.process["events"]
            if event["kind"] == "call" and event.get("targets")
        }
        target = calls["updatePeersInternal"]["targets"][0]
        self.assertEqual(target["name"], "updatePeersInternal")
        self.assertEqual(target["relation"], "CALLS")
        self.assertEqual(target["kind"], "fn")
        root_call = self.process["events"][0]
        self.assertEqual(root_call["kind"], "call")
        self.assertEqual(root_call["name"], "updatePeersInternal")

    def test_nested_expression_calls_attach_to_parent_event(self):
        assignments = [
            event for event in self.process["events"]
            if event["kind"] == "assignment" and event.get("nestedCalls")
        ]
        merge = next(
            call
            for event in assignments
            for call in event["nestedCalls"]
            if call["name"] == "merge"
        )
        self.assertEqual(merge["viaRelation"], "ASSIGNMENT_CALL")
        self.assertEqual(merge["targets"][0]["name"], "merge")
        self.assertEqual(merge["targets"][0]["relation"], "CALLS")

    def test_assignments_and_parameters_are_present(self):
        writes = {
            write["name"]
            for item in self.process["stateAccess"]
            for write in item["writesTo"]
        }
        self.assertIn("updated", writes)
        self.assertIn("wasMember", writes)
        self.assertIn("wasHidden", writes)
        self.assertEqual([p["name"] for p in self.process["parameters"]], ["transaction", "peers", "update"])

    def test_name_search_and_ambiguity(self):
        matches = list_functions(Path(DEFAULT_CATALOG), "updatePeers")
        self.assertGreater(len(matches), 1)
        self.assertIn("updatePeersCustom", {row["name"] for row in matches})
        with self.assertRaises(LookupError):
            extract_process(Path(DEFAULT_CATALOG), name="updatePeers")

    def test_loop_events_are_projected(self):
        process = extract_process(
            Path(DEFAULT_CATALOG),
            function_id="packages/Loom/Sources/LoomCompiler/SVG.swift:94:4:94:95",
        )
        self.assertEqual(process["diagnostics"]["loopCount"], 1)
        self.assertEqual(process["diagnostics"]["eventsByKind"], {"assignment": 1, "loop": 1})
        self.assertEqual(process["diagnostics"]["edgesByKind"], {"NEXT": 2, "TRUE": 1})


if __name__ == "__main__":
    unittest.main()
