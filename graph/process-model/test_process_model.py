from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

import jsonschema

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from alignment import align_by_logic
from loom_extractor import extract_loom_model
from process_model import SCHEMA, AtomDefinition, atom_record, evidence_index, process_model, write_json

OUT_DIR = HERE.parents[1].parent / "graphKoda-data" / "process-model"
SCHEMA_PATH = HERE / "schema" / "process-model.v0.schema.json"


def tiny_model(process_id: str, title: str, atom_names: list[str]) -> dict:
    atom_defs = [AtomDefinition(name, "test", f"Test atom {name}") for name in atom_names]
    atoms = [atom_record(definition, [f"ev:{process_id}:{definition.id}"]) for definition in atom_defs]
    return process_model(
        process_id=process_id, title=title, process_key="test.process", platform="test",
        role="reference", summary="test", triggers=[{"kind": "test"}], states=[], steps=[],
        atoms=atoms,
        evidence=[{"stableId": f"ev:{process_id}:{definition.id}", "unit": "test", "file": "test", "kind": "test"} for definition in atom_defs],
    )


class LoomExtractorTest(unittest.TestCase):
    def test_extracts_ordered_calls_state_writes_and_ignores_strings_comments(self):
        text = "\n".join([
            'meta title = "About"',
            "import ui, aboutFeature",
            'import custom from "./custom.loom"',
            "state count = 0",
            "func helper(x) = x + 1",
            "on primary(id) {",
            '    let fake = "ui.fakeCall() should not count"',
            "    // ui.commentedCall() should not count",
            "    count = count + 1",
            "    aboutFeature.accept()",
            "    ui.done()",
            "}",
            "",
        ])
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "sample.loom").write_text(text, encoding="utf-8")
            model = extract_loom_model(root)
        self.assertEqual(model["counts"]["files"], 1)
        self.assertEqual(model["counts"]["handlers"], 1)
        self.assertEqual(model["counts"]["states"], 1)
        self.assertEqual(model["counts"]["functions"], 1)
        self.assertEqual(len(model["processes"]), 1)
        process = model["processes"][0]
        self.assertEqual(process["platform"], "macos-loom")
        self.assertEqual(process["role"], "ui-reference")
        self.assertEqual(process["triggers"][0]["event"], "primary")
        self.assertEqual(process["triggers"][0]["params"], ["id"])
        self.assertEqual(
            [(step["kind"], step.get("target")) for step in process["steps"]],
            [("mutate", "count"), ("call", "aboutFeature.accept"), ("call", "ui.done")],
        )
        doc = model["documents"][0]
        self.assertEqual(doc["imports"], ["ui", "aboutFeature", "custom"])
        self.assertEqual(doc["metas"]["title"], "About")
        self.assertEqual(process["states"][0]["id"], "count")

    def test_handles_one_line_handler_and_quoted_import_alias(self):
        text = 'import ui\nstate x = 0\non tap(id) { x = 2; ui.done() }\n'
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "short.loom").write_text(text, encoding="utf-8")
            model = extract_loom_model(root)
        process = model["processes"][0]
        self.assertEqual([step["kind"] for step in process["steps"]], ["mutate", "call"])
        self.assertEqual(process["steps"][1]["target"], "ui.done")


class AlignmentTest(unittest.TestCase):
    def test_alignment_uses_atoms_only_and_ignores_process_names(self):
        reference = tiny_model("whatever-unrelated-name-a", "Totally different title", ["guard.sample", "effect.sample"])
        legacy = tiny_model("another-name-b", "Another title", ["guard.sample", "effect.sample"])
        # Names, ids, roles and platforms are not semantic inputs. Only atom sets matter.
        legacy["id"] = "rename-me"
        legacy["title"] = "rename-me-too"
        result = align_by_logic(reference, legacy, required_core_atoms=["guard.sample", "effect.sample"])
        self.assertEqual(result["comparisonBasis"], "logic-atoms-only")
        self.assertEqual(result["nameBasedSignalsUsed"], [])
        self.assertEqual(result["scores"]["allAtomsJaccard"], 1.0)
        self.assertEqual(result["requiredCore"]["converged"], True)

    def test_same_names_with_different_logic_do_not_match(self):
        reference = tiny_model("updateUser", "updateUser", ["guard.min_preserves_full"])
        legacy = tiny_model("updateUser", "updateUser", ["effect.other"])
        result = align_by_logic(reference, legacy)
        self.assertEqual(result["sharedAtoms"], [])
        self.assertEqual(result["scores"]["allAtomsJaccard"], 0.0)
        self.assertIn("guard.min_preserves_full", result["referenceOnlyAtoms"])
        self.assertIn("effect.other", result["legacyOnlyAtoms"])


@unittest.skipUnless((OUT_DIR / "pilots" / "user-update" / "alignment.json").is_file(), "process-model artifacts have not been built")
class GeneratedArtifactsTest(unittest.TestCase):
    def test_generated_models_match_schema_and_core_logic_converges(self):
        schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
        validator = jsonschema.Draft202012Validator(schema)
        pilot = OUT_DIR / "pilots" / "user-update"
        for name in ["reference.process.json", "legacy.process.json"]:
            model = json.loads((pilot / name).read_text(encoding="utf-8"))
            errors = list(validator.iter_errors(model))
            self.assertEqual(errors, [], f"{name}: {errors[0].message if errors else ''}")
            self.assertEqual(model["schema"], SCHEMA)
        alignment = json.loads((pilot / "alignment.json").read_text(encoding="utf-8"))
        self.assertEqual(alignment["comparisonBasis"], "logic-atoms-only")
        self.assertEqual(alignment["nameBasedSignalsUsed"], [])
        self.assertEqual(alignment["requiredCore"]["converged"], True)
        self.assertEqual(alignment["requiredCore"]["referenceCoverage"], 1.0)
        self.assertEqual(alignment["requiredCore"]["legacyCoverage"], 1.0)
        self.assertEqual(len(alignment["sharedAtoms"]), 4)
        self.assertEqual(set(alignment["referenceOnlyAtoms"]), {"effect.reconcile_story_subscriptions", "effect.update_presence"})
        self.assertEqual(set(alignment["legacyOnlyAtoms"]), {
            "cleanup.omit_undefined_fields", "guard.skip_equal_usernames", "validation.require_identity",
        })
        loom = json.loads((OUT_DIR / "loom" / "loom-model.json").read_text(encoding="utf-8"))
        first = loom["processes"][0]
        self.assertEqual(list(validator.iter_errors(first)), [])
        self.assertEqual(loom["counts"]["files"], 922)
        self.assertGreater(loom["counts"]["handlers"], 3000)
        host_model = json.loads((OUT_DIR / "loom" / "loom-host-model.json").read_text(encoding="utf-8"))
        self.assertGreater(host_model["counts"]["linkedCallSteps"], 3000)
        self.assertGreater(host_model["counts"]["linkedProcesses"], 2000)
        self.assertEqual(host_model["counts"]["callStepsByStyle"]["dotted"]["linked"], host_model["counts"]["linkedCallSteps"])
        about = next(
            process for process in host_model["processes"]
            if process["id"].startswith("loom:packages/AboutFeatureUI/")
            and any(step.get("target") == "aboutFeature.accept" for step in process["steps"])
        )
        accept = next(step for step in about["steps"] if step.get("target") == "aboutFeature.accept")
        self.assertEqual(accept["hostBinding"]["status"], "linked")
        host = accept["hostBinding"]["targets"][0]
        self.assertEqual(host["hostFunctionName"], "AboutFeatureLoomLibrary.make")
        self.assertTrue(host["registrationFile"].endswith("AboutFeatureLoomLibrary.swift"))
        self.assertEqual(list(validator.iter_errors(about)), [])

    def test_each_atom_carries_existing_evidence(self):
        pilot = OUT_DIR / "pilots" / "user-update"
        for name in ["reference.process.json", "legacy.process.json"]:
            model = json.loads((pilot / name).read_text(encoding="utf-8"))
            idx = evidence_index(model)
            for atom in model["logicAtoms"]:
                self.assertGreater(len(atom["evidenceIds"]), 0)
                for evidence_id in atom["evidenceIds"]:
                    self.assertIn(evidence_id, idx)


if __name__ == "__main__":
    unittest.main()
