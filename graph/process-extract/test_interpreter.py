from __future__ import annotations

import unittest
from pathlib import Path

from common_model import DEFAULT_TS_CATALOG, extract_ts_process, swift_to_common
from extract import DEFAULT_CATALOG, extract_process
from interpreter import DEFAULT_TESTS, SCHEMA, compare_processes, execute

SWIFT_UPDATE_PEERS = "submodules/telegram-ios/submodules/TelegramCore/Sources/UpdatePeers.swift:142:0:222:1"
TS_UPDATE_USER = "src/global/reducers/users.ts:65:7:81:1"


class InterpreterTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not DEFAULT_CATALOG.exists() or not DEFAULT_TS_CATALOG.exists():
            raise unittest.SkipTest("Swift or TS graph catalog missing")
        cls.swift = swift_to_common(
            extract_process(Path(DEFAULT_CATALOG), function_id=SWIFT_UPDATE_PEERS)
        )
        cls.ts = extract_ts_process(Path(DEFAULT_TS_CATALOG), function_id=TS_UPDATE_USER)
        cls.report = compare_processes(cls.swift, cls.ts)

    def test_ts_decision_sequence_reaches_contact_and_replace(self):
        result = execute(self.ts, {
            "id": "contact", "decisionPolicy": "false",
            "choices": [False, True], "loopIterations": 0,
        })
        self.assertEqual(result["status"], "returned")
        self.assertEqual(
            {call["targetName"] for call in result["executedCalls"]},
            {"updateContactList", "replaceUsers"},
        )
        self.assertEqual([d["chosen"] for d in result["decisions"]], ["false", "true"])

    def test_ts_early_return_branch(self):
        result = execute(self.ts, {
            "id": "early", "decisionPolicy": "false",
            "choices": [True], "loopIterations": 0,
        })
        self.assertEqual(result["status"], "returned")
        self.assertEqual(result["executedCalls"], [])
        self.assertEqual(result["abstractTrace"], ["write", "write", "decision", "return"])

    def test_swift_loops_are_bounded_by_loop_iterations(self):
        result = execute(self.swift, {
            "id": "loops", "decisionPolicy": "false",
            "loopIterations": 0,
        })
        self.assertNotEqual(result["status"], "step-limit")
        self.assertIn("loop", result["abstractTrace"])
        self.assertGreater(result["coverage"], 0)

    def test_abstract_comparison_report(self):
        report = self.report
        self.assertEqual(report["schema"], SCHEMA)
        self.assertEqual(report["summary"]["testCount"], len(DEFAULT_TESTS))
        self.assertEqual(report["summary"]["abstractTraceEqualCount"], 0)
        self.assertGreater(report["summary"]["meanAbstractTraceSimilarity"], 0)
        self.assertLess(report["summary"]["meanAbstractTraceSimilarity"], 0.5)
        self.assertLess(report["summary"]["meanCallTargetJaccard"], 0.2)
        contact = next(row for row in report["tests"] if row["testCase"]["id"] == "contact_branch_no_loops")
        self.assertEqual(contact["right"]["status"], "returned")
        self.assertIn("updateContactList", {
            call["targetName"] for call in contact["right"]["executedCalls"]
        })
        self.assertEqual(contact["left"]["status"], "completed")


if __name__ == "__main__":
    unittest.main()
