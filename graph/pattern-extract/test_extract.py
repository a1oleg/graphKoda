from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

from neo4j import GraphDatabase

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import extract
import distill_candidates


class PatternLibraryV4Test(unittest.TestCase):
    def test_library_is_parameterized_templates_only(self):
        library = extract.load_library(HERE / "pattern-library.v4.json")
        self.assertEqual(library["schema"], "graphKoda.patternLibrary.v3")
        self.assertEqual(library["version"], "4.0.0")
        self.assertEqual(library["persistence"], "neo4j-cypher-only")
        self.assertIs(library["duckdbUsed"], False)
        self.assertEqual(len(library["rules"]), 7)
        self.assertEqual(len({rule["id"] for rule in library["rules"]}), 7)
        self.assertEqual(sum(rule["category"] == "algorithm" for rule in library["rules"]), 5)
        self.assertEqual(sum(rule["category"] == "design-pattern" for rule in library["rules"]), 2)
        ids = {rule["id"] for rule in library["rules"]}
        self.assertNotIn("algorithm.collection.map", ids)
        self.assertNotIn("pattern.observer.subscription", ids)
        self.assertTrue(all(not rule_id.startswith("algorithm.collection.") for rule_id in ids))
        self.assertEqual(len(ids), 7)
        for rule in library["rules"]:
            self.assertEqual(rule["detector"], "neo4j_cypher_subgraph")
            self.assertIn(rule["template"], library["templates"])
            self.assertTrue(library["templates"][rule["template"]]["cypher"].strip())
            self.assertTrue(rule["components"])
            self.assertGreater(len(rule["description"]), 30)
            self.assertNotIn("expectedStableIds", rule)
            self.assertNotIn("instances", rule)
            if rule["template"] == "role_cooccurrence":
                self.assertGreaterEqual(len(rule["roles"]), 2)
                self.assertIn(rule["topology"], library["topologies"])
                self.assertEqual(rule["topology"], "same_receiver_root")
        self.assertEqual(set(library["templates"]), {"role_cooccurrence", "receiver_write_cooccurrence", "nested_object_spread"})
        self.assertIn("lookup", library["primitiveRoles"])
        self.assertIn("algorithm.set.reconcile", ids)
        self.assertIn("algorithm.pipeline.filter_map", ids)
        self.assertIn("pattern.unit_of_work.transactional_write", ids)
        self.assertIn("pattern.immutable_nested_update", ids)

    def test_variable_template_parameters_validate_and_expand(self):
        library = extract.load_library(HERE / "pattern-library.v4.json")
        rule = next(item for item in library["rules"] if item["id"] == "algorithm.set.reconcile")
        params = extract.build_template_params(library, rule)
        self.assertEqual(params["topology"], "same_receiver_root")
        self.assertEqual(params["requiredRoles"], ["membership", "addition", "removal"])
        role_pairs = {(item["name"], item["role"]) for item in params["roleDefs"]}
        self.assertIn(("contains", "membership"), role_pairs)
        self.assertIn(("append", "addition"), role_pairs)
        self.assertIn(("removeall", "removal"), role_pairs)
        self.assertIn({"suffix": "contains", "role": "membership"}, params["suffixRoles"])

        candidate = dict(rule, id="candidate.test", topology="same_scope", roles=["filter", "map"])
        params = extract.build_template_params(library, candidate)
        self.assertEqual(params["topology"], "same_scope")
        self.assertEqual(set(params["requiredRoles"]), {"filter", "map"})
        with self.assertRaisesRegex(ValueError, "at least two distinct roles"):
            extract.build_template_params(library, dict(rule, roles=["map"]))
        with self.assertRaisesRegex(ValueError, "unknown topology"):
            extract.build_template_params(library, dict(rule, topology="same_receiver_magic"))

        raw = json.loads((HERE / "candidates.seed.json").read_text(encoding="utf-8"))
        for index, item in enumerate(raw["candidates"]):
            normalized = distill_candidates.normalize_candidate(item, index)
            extract.build_template_params(library, normalized)


@unittest.skipUnless((extract.REPO_ROOT / "graph" / ".env").is_file(), "Neo4j credentials are unavailable")
class PatternGraphTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        env = extract.load_env_file(extract.REPO_ROOT / "graph" / ".env")
        try:
            cls.driver = GraphDatabase.driver(
                env["NEO4J_URI"],
                auth=(env.get("NEO4J_USER") or env.get("NEO4J_USERNAME"), env["NEO4J_PASSWORD"]),
                notifications_min_severity="OFF",
            )
            cls.driver.verify_connectivity()
        except Exception as error:
            raise unittest.SkipTest(f"Neo4j is unavailable: {error}")

    @classmethod
    def tearDownClass(cls):
        cls.driver.close()

    def rows(self, database, query, **params):
        with self.driver.session(database=database) as session:
            return [record.data() for record in session.run(query, **params)]

    def test_only_composite_v4_instances_and_rules_remain_in_both_graphs(self):
        expected = {
            "web-ts": ("neo4j", 154, 7, 259, 154),
            "macos-swift": ("telegram-macos", 1283, 6, 4057, 1154),
        }
        for target, (database, instances, rules, evidence, functions) in expected.items():
            runs = self.rows(database, "MATCH (r:PatternExtractionRun {target: $target}) RETURN properties(r) AS run", target=target)
            self.assertEqual(len(runs), 1, f"{target}: exactly one live run expected")
            run = runs[0]["run"]
            self.assertEqual(run["status"], "completed")
            self.assertEqual(run["extractorVersion"], "1.5.0")
            self.assertEqual(run["libraryVersion"], "4.0.0")
            self.assertEqual(run["instancesWritten"], instances)
            counts = json.loads(run["countsJson"])
            self.assertEqual(counts["patternInstances"], instances)
            self.assertEqual(counts["functionsMatched"], functions)
            self.assertEqual(sum(counts["byPattern"].values()), instances)
            self.assertEqual(self.rows(database, "MATCH (i:PatternInstance {target: $target}) RETURN count(i) AS n", target=target)[0]["n"], instances)
            self.assertEqual(self.rows(database, "MATCH (r:PatternRule {target: $target}) RETURN count(r) AS n", target=target)[0]["n"], rules)
            self.assertEqual(self.rows(database, "MATCH (:PatternInstance {target: $target})-[:EVIDENCE]->() RETURN count(*) AS n", target=target)[0]["n"], evidence)
            self.assertEqual(self.rows(database, "MATCH (:Fn)-[:HAS_PATTERN]->(i:PatternInstance {target: $target}) RETURN count(i) AS n", target=target)[0]["n"], instances)
            self.assertEqual(self.rows(database, "MATCH (i:PatternInstance {target: $target})-[:INSTANCE_OF]->(:PatternRule) RETURN count(i) AS n", target=target)[0]["n"], instances)
            self.assertEqual(self.rows(database, "MATCH (r:PatternExtractionRun {target: $target})-[:PRODUCED]->(i) RETURN count(i) AS n", target=target)[0]["n"], instances)
            self.assertEqual(self.rows(database, "MATCH (i:PatternInstance {target: $target}) WHERE i.patternId STARTS WITH 'algorithm.collection.' RETURN count(i) AS n", target=target)[0]["n"], 0)
            self.assertEqual(self.rows(database, "MATCH (i:PatternInstance {target: $target}) WHERE i.ruleId = 'pattern.observer.subscription' RETURN count(i) AS n", target=target)[0]["n"], 0)
            self.assertTrue(all(rule["ruleId"] != "algorithm.collection.map" for rule in self.rows(database, "MATCH (r:PatternRule {target: $target}) RETURN r.ruleId AS ruleId", target=target)))
            self.assertEqual(self.rows(database, "MATCH (r:PatternRule {target: $target}) WHERE r.detector <> 'neo4j_cypher_subgraph' RETURN count(r) AS n", target=target)[0]["n"], 0)
        self.assertGreater(self.rows("neo4j", "MATCH (:Call) RETURN count(*) AS n")[0]["n"], 10000)
        self.assertGreater(self.rows("telegram-macos", "MATCH (:Call) RETURN count(*) AS n")[0]["n"], 1000000)
        self.assertGreater(self.rows("neo4j", "MATCH (:PatternInstance:AlgorithmInstance) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows("neo4j", "MATCH (:PatternInstance:DesignPatternInstance) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows("telegram-macos", "MATCH (:PatternInstance:AlgorithmInstance) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows("telegram-macos", "MATCH (:PatternInstance:DesignPatternInstance) RETURN count(*) AS n")[0]["n"], 0)

    def test_composite_roles_and_evidence_roundtrip(self):
        rows = self.rows("telegram-macos", """
          MATCH (i:PatternInstance {patternId:'algorithm.set.reconcile', target:'macos-swift'})-[e:EVIDENCE]->(x)
          RETURN i.rolesJson AS roles, i.derivationJson AS derivation,
                 collect(DISTINCT e.role) AS rolesApplied, count(x) AS evidenceCount LIMIT 1
        """)
        self.assertEqual(len(rows), 1)
        roles = json.loads(rows[0]["roles"])
        self.assertIn("membershipCallIds", roles)
        self.assertIn("additionCallIds", roles)
        self.assertIn("removalCallIds", roles)
        self.assertEqual(set(rows[0]["rolesApplied"]), {"membership", "addition", "removal"})
        self.assertEqual(json.loads(rows[0]["derivation"])["detector"], "neo4j_cypher_subgraph")
        self.assertGreaterEqual(rows[0]["evidenceCount"], 3)

        mac = self.rows("telegram-macos", """
          MATCH (i:PatternInstance {patternId:'pattern.unit_of_work.transactional_write', target:'macos-swift'})-[e:EVIDENCE]->(x)
          RETURN i.rolesJson AS roles, collect(DISTINCT e.role) AS rolesApplied LIMIT 1
        """)
        self.assertEqual(mac[0]["rolesApplied"], ["writes"])
        self.assertGreaterEqual(len(json.loads(mac[0]["roles"])["writesCallIds"]), 2)

        pipeline = self.rows("telegram-macos", """
          MATCH (i:PatternInstance {patternId:'algorithm.pipeline.filter_map', target:'macos-swift'})-[e:EVIDENCE]->(x)
          RETURN i.rolesJson AS roles, collect(DISTINCT e.role) AS rolesApplied LIMIT 1
        """)
        pipeline_roles = json.loads(pipeline[0]["roles"])
        self.assertEqual(set(pipeline[0]["rolesApplied"]), {"filter", "map"})
        self.assertTrue(pipeline_roles["filterCallIds"])
        self.assertTrue(pipeline_roles["mapCallIds"])

        syntax = self.rows("neo4j", """
          MATCH (i:PatternInstance {patternId:'pattern.immutable_nested_update', target:'web-ts'})-[e:EVIDENCE]->(x)
          RETURN collect(DISTINCT e.role) AS rolesApplied, count(x) AS evidenceCount LIMIT 1
        """)
        self.assertEqual(syntax[0]["rolesApplied"], ["matchedExpression"])
        self.assertGreater(syntax[0]["evidenceCount"], 0)

    def test_swift_first_extractor_structural_cfg_overlay_is_present(self):
        database = "telegram-macos"
        expected = {
            "NEXT": 1046636, "TRUE": 301738, "FALSE": 257932,
            "OPTION_CASE": 63697, "OPTION_DEFAULT": 6307, "CATCH": 2412,
            "DEFER_EXECUTES": 5943,
            "ARGUMENT_CALL": 312158, "RETURN_CALL": 82255,
            "ASSIGNMENT_CALL": 99108, "RECEIVER_CALL": 31686,
        }
        for rel_type, count in expected.items():
            actual = self.rows(database, f"MATCH ()-[r:`{rel_type}`]->() RETURN count(r) AS n")[0]["n"]
            self.assertEqual(actual, count, rel_type)
        for query in (
            "MATCH ()-[r:LEXICAL_NEXT]->() RETURN count(r) AS n",
            "MATCH (n) WHERE n:System OR n:SystemPrimitive RETURN count(n) AS n",
            "MATCH (n) WHERE n.systemPrimitive IS NOT NULL OR n.primitiveFamily IS NOT NULL OR n.primitiveEvidence IS NOT NULL OR n.primitiveName IS NOT NULL OR n.receiverRoot IS NOT NULL RETURN count(n) AS n",
        ):
            self.assertEqual(self.rows(database, query)[0]["n"], 0)
        sample = self.rows(database, """
          MATCH (b:Branch {branchKind:'if_statement'})-[t:TRUE]->(yes), (b)-[f:FALSE]->(no)
          WHERE t.source = 'swift-syntax-cfg'
          RETURN count(*) AS n LIMIT 1
        """)
        self.assertGreater(sample[0]["n"], 0)

    def test_swift_value_capture_and_callback_layers_are_present(self):
        database = "telegram-macos"
        expected = {
            "READS_FROM": 1201048, "CAPTURES_VALUE": 123920,
            "READS_PROPERTY": 447770,
            "INVOKES_CALLBACK_PROPERTY": 10068,
            "ARGUMENT_BINDS_TO": 506999, "CALLBACK_ARGUMENT": 133758,
            "CALLBACK_PARAMETER": 9927,
            "INVOKES_CALLBACK_PARAMETER": 9844, "INVOKES_CLOSURE": 4925,
            "ALIASES_CALLBACK": 3948, "CALLBACK_STORED_IN_PROPERTY": 9714,
            "CALLBACK_STORED_IN_CONTAINER": 191, "INVOKES_CALLBACK_IN_CONTAINER": 113,
            "ALIASES_CONTAINER": 77,
        }
        for rel_type, count in expected.items():
            actual = self.rows(database, f"MATCH ()-[r:`{rel_type}`]->() RETURN count(r) AS n")[0]["n"]
            self.assertEqual(actual, count, rel_type)
        self.assertGreater(self.rows(database, "MATCH (:CallbackFn)-[:CAPTURES_VALUE]->(:Parameter) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH (:Call)-[:CALLBACK_ARGUMENT]->(:CallbackFn) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH (:Call)-[:ARGUMENT_BINDS_TO]->(:Parameter) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH (:Call)-[:CALLBACK_PARAMETER]->(:Parameter) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH (:Call)-[:INVOKES_CLOSURE]->(:CallbackFn) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH (:Call)-[:INVOKES_CALLBACK_PARAMETER]->(:Parameter) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH (:LocalBinding)-[:ALIASES_CALLBACK]->(:CallbackFn) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH ()-[:CALLBACK_STORED_IN_PROPERTY]->(:PropertyDeclaration) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH ()-[:CALLBACK_STORED_IN_CONTAINER]->() RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH (:Call)-[:INVOKES_CALLBACK_IN_CONTAINER]->() RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, "MATCH ()-[:ALIASES_CONTAINER]->() RETURN count(*) AS n")[0]["n"], 0)

    def test_swift_generic_signatures_overloads_and_dynamic_targets_are_present(self):
        database = "telegram-macos"
        counts = {
            "HAS_GENERIC_SIGNATURE": 1771, "SIGNATURE_PARAMETER": 4022,
            "SPECIALIZES_SIGNATURE": 6435, "GENERIC_ARGUMENT_BINDS_PARAMETER": 6529,
            "DYNAMIC_CALL_TARGET": 22807, "HAS_OVERLOAD_MEMBER": 19090,
            "OVERLOAD_CANDIDATE": 7573,
        }
        for rel_type, count in counts.items():
            actual = self.rows(database, f"MATCH ()-[r:`{rel_type}`]->() RETURN count(r) AS n")[0]["n"]
            self.assertEqual(actual, count, rel_type)
        self.assertEqual(
            self.rows(database, "MATCH (n:SwiftGenericSignature) RETURN count(n) AS n")[0]["n"], 1771)
        self.assertEqual(
            self.rows(database, "MATCH (n:SwiftOverloadGroup) RETURN count(n) AS n")[0]["n"], 7757)
        self.assertEqual(self.rows(database, """
          MATCH (:SwiftGenericTypeUse)-[r:SPECIALIZES_SIGNATURE]->(:SwiftGenericSignature)
          RETURN count(*) AS n
        """)[0]["n"], 6435)
        self.assertEqual(self.rows(database, """
          MATCH (:Call)-[r:DYNAMIC_CALL_TARGET]->()
          WHERE r.via = 'callback-property'
          RETURN count(*) AS n
        """)[0]["n"], 7984)
        self.assertGreater(self.rows(database, """
          MATCH (:Call)-[:OVERLOAD_CANDIDATE]->(:Fn)
          RETURN count(*) AS n
        """)[0]["n"], 0)

    def test_swift_compiler_typechecked_semantic_overlay_is_present(self):
        database = "telegram-macos"
        checks = self.rows(database, """
          MATCH (c:SwiftSemanticCheck)
          RETURN c.moduleName AS module, c.status AS status, c.compiler AS compiler,
                 c.semanticCallTargets AS calls ORDER BY module
        """)
        self.assertEqual(
            [row["module"] for row in checks],
            ["Candidate", "ChatHistoryChanges", "LoomAudioPayload", "LoomWireBytes", "MTProtoRustEngineMapping", "XMLCoder"],
        )
        self.assertEqual([row["status"] for row in checks], ["typechecked"] * 6)
        self.assertEqual(
            [row["compiler"] for row in checks],
            [
                "Swift 5.10 (swift:5.10 Linux container)",
                "Swift 5.10 (swift:5.10 Linux container)",
                "Swift 6.2 (swift:6.2 Linux container)",
                "Swift 6.2 (swift:6.2 Linux container)",
                "Swift 5.10 (swift:5.10 Linux container)",
                "Swift 5.10 (swift:5.10 Linux container)",
            ],
        )
        self.assertEqual([row["calls"] for row in checks], [0, 22, 17, 0, 9, 1])
        self.assertEqual(self.rows(database, "MATCH ()-[r:SEMANTIC_CHECK_OF_MODULE]->() RETURN count(r) AS n")[0]["n"], 8)
        self.assertEqual(self.rows(database, "MATCH ()-[r:SEMANTIC_CALL_TARGET]->() RETURN count(r) AS n")[0]["n"], 49)
        self.assertEqual(self.rows(database, """
          MATCH (:Call)-[r:SEMANTIC_CALL_TARGET]->(:Fn)
          WHERE r.genericSubstitution IS NOT NULL
          RETURN count(*) AS n
        """)[0]["n"], 23)
        self.assertEqual(self.rows(database, "MATCH (n:SwiftSemanticMemberUse) RETURN count(n) AS n")[0]["n"], 357)
        self.assertEqual(self.rows(database, "MATCH ()-[r:SEMANTIC_MEMBER_TARGET]->() RETURN count(r) AS n")[0]["n"], 357)
        self.assertEqual(self.rows(database, "MATCH ()-[r:SEMANTIC_MEMBER_USE_IN_FN]->() RETURN count(r) AS n")[0]["n"], 357)
        self.assertEqual(self.rows(database, """
          MATCH (:SwiftSemanticMemberUse)-[:SEMANTIC_MEMBER_TARGET]->(:PropertyDeclaration)
          RETURN count(*) AS n
        """)[0]["n"], 357)
        self.assertGreater(self.rows(database, "MATCH ()-[:READS_PROPERTY]->(:PropertyDeclaration) RETURN count(*) AS n")[0]["n"], 0)
        self.assertGreater(self.rows(database, """
          MATCH (:Call)-[:INVOKES_CALLBACK_PROPERTY]->(:PropertyDeclaration)
          RETURN count(*) AS n
        """)[0]["n"], 0)
        self.assertGreater(self.rows(database, """
          MATCH ()-[r:READS_PROPERTY]->() WHERE r.resolution = 'receiver-syntactic-type'
          RETURN count(*) AS n
        """)[0]["n"], 0)
        effects = self.rows(database, """
          MATCH (c:Call) WHERE c.callHasAwait = true OR c.callTryKind IS NOT NULL
          RETURN count(c) AS total,
                 count(CASE WHEN c.callHasAwait = true THEN 1 END) AS await,
                 count(CASE WHEN c.callTryKind = 'try' THEN 1 END) AS plain_try,
                 count(CASE WHEN c.callTryKind = 'optional' THEN 1 END) AS optional_try,
                 count(CASE WHEN c.callTryKind = 'force' THEN 1 END) AS force_try
        """)[0]
        self.assertEqual(effects, {
            "total": 19143, "await": 1290, "plain_try": 14648,
            "optional_try": 3776, "force_try": 227,
        })

    def test_swift_module_import_graph_is_present(self):
        database = "telegram-macos"
        modules = self.rows(database, """
          MATCH (m:SwiftModule)
          RETURN count(m) AS total,
                 count(CASE WHEN m.isLocalModule = true THEN 1 END) AS local
        """)[0]
        self.assertEqual(modules, {"total": 1427, "local": 436})
        for rel_type, count in {"IN_MODULE": 67695, "IMPORTS_MODULE": 67695, "IMPORTS": 6756}.items():
            actual = self.rows(database, f"MATCH ()-[r:`{rel_type}`]->() RETURN count(r) AS n")[0]["n"]
            self.assertEqual(actual, count, rel_type)
        self.assertEqual(self.rows(database, """
          MATCH (:SwiftModule {name:'LoomUI'})-[:IMPORTS]->(:SwiftModule {name:'AppKit'})
          RETURN count(*) AS n
        """)[0]["n"], 1)
        self.assertGreater(self.rows(database, """
          MATCH (:ImportDeclaration)-[:IN_MODULE]->(:SwiftModule)
          RETURN count(*) AS n
        """)[0]["n"], 0)

    def test_swift_generic_parameter_declarations_are_present(self):
        database = "telegram-macos"
        self.assertEqual(
            self.rows(database, "MATCH (p:SwiftGenericParameter) RETURN count(p) AS n")[0]["n"],
            4022,
        )
        self.assertEqual(
            self.rows(database, "MATCH ()-[r:HAS_GENERIC_PARAMETER]->() RETURN count(r) AS n")[0]["n"],
            4022,
        )
        owners = self.rows(database, """
          MATCH (o)-[:HAS_GENERIC_PARAMETER]->(:SwiftGenericParameter)
          RETURN count(DISTINCT o) AS n
        """)[0]["n"]
        self.assertEqual(owners, 1771)
        self.assertGreater(self.rows(database, """
          MATCH (o:Fn)-[:HAS_GENERIC_PARAMETER]->(:SwiftGenericParameter)
          RETURN count(*) AS n
        """)[0]["n"], 0)
        self.assertGreater(self.rows(database, """
          MATCH (o:TypeDeclaration)-[:HAS_GENERIC_PARAMETER]->(:SwiftGenericParameter)
          RETURN count(*) AS n
        """)[0]["n"], 0)

    def test_swift_generic_constraints_and_type_uses_are_present(self):
        database = "telegram-macos"
        nodes = self.rows(database, """
          MATCH (u:SwiftGenericTypeUse) RETURN count(u) AS uses
        """)[0]["uses"]
        constraints = self.rows(database, """
          MATCH (c:SwiftGenericConstraint) RETURN count(c) AS constraints
        """)[0]["constraints"]
        self.assertEqual((nodes, constraints), (39608, 1581))
        expected = {
            "HAS_TYPE_USE": 39601, "USES_TYPE": 7753, "TYPE_ARGUMENT": 10929,
            "HAS_GENERIC_CONSTRAINT": 1577, "CONSTRAINS_TO_TYPE": 377,
        }
        for rel_type, count in expected.items():
            actual = self.rows(database, f"MATCH ()-[r:`{rel_type}`]->() RETURN count(r) AS n")[0]["n"]
            self.assertEqual(actual, count, rel_type)
        self.assertEqual(self.rows(database, """
          MATCH (o)-[:HAS_TYPE_USE]->(u:SwiftGenericTypeUse)
          RETURN count(DISTINCT o) AS n
        """)[0]["n"], 19077)
        self.assertGreater(self.rows(database, """
          MATCH (:SwiftGenericTypeUse)-[r:TYPE_ARGUMENT]->(:TypeDeclaration)
          RETURN count(*) AS n
        """)[0]["n"], 0)
        self.assertGreater(self.rows(database, """
          MATCH (:SwiftGenericParameter)-[:HAS_GENERIC_CONSTRAINT]->(:SwiftGenericConstraint)
          RETURN count(*) AS n
        """)[0]["n"], 0)

    def test_old_file_results_were_removed(self):
        self.assertFalse((extract.DEFAULT_DATA_ROOT / "pattern-extract").exists())
        self.assertFalse((extract.DEFAULT_DATA_ROOT / "pattern-extract" / "web-ts" / "instances.jsonl").exists())


if __name__ == "__main__":
    unittest.main()
