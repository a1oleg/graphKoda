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


class PatternLibraryV3Test(unittest.TestCase):
    def test_library_is_parameterized_templates_only(self):
        library = extract.load_library(HERE / "pattern-library.v3.json")
        self.assertEqual(library["schema"], "graphKoda.patternLibrary.v3")
        self.assertEqual(library["version"], "3.0.0")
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
        self.assertEqual(set(library["templates"]), {"role_cooccurrence", "receiver_write_cooccurrence", "nested_object_spread"})
        self.assertIn("lookup", library["primitiveRoles"])
        self.assertIn("algorithm.set.reconcile", ids)
        self.assertIn("algorithm.pipeline.filter_map", ids)
        self.assertIn("pattern.unit_of_work.transactional_write", ids)
        self.assertIn("pattern.immutable_nested_update", ids)

    def test_variable_template_parameters_validate_and_expand(self):
        library = extract.load_library(HERE / "pattern-library.v3.json")
        rule = next(item for item in library["rules"] if item["id"] == "algorithm.set.reconcile")
        params = extract.build_template_params(library, rule)
        self.assertEqual(params["topology"], "same_scope")
        self.assertEqual(params["requiredRoles"], ["membership", "addition", "removal"])
        role_pairs = {(item["name"], item["role"]) for item in params["roleDefs"]}
        self.assertIn(("contains", "membership"), role_pairs)
        self.assertIn(("append", "addition"), role_pairs)
        self.assertIn(("removeall", "removal"), role_pairs)
        self.assertIn({"suffix": "contains", "role": "membership"}, params["suffixRoles"])

        candidate = dict(rule, id="candidate.test", topology="same_receiver_root", roles=["filter", "map"])
        params = extract.build_template_params(library, candidate)
        self.assertEqual(params["topology"], "same_receiver_root")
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

    def test_only_composite_v3_instances_and_rules_remain_in_both_graphs(self):
        expected = {
            "web-ts": ("neo4j", 172, 7, 321, 169),
            "macos-swift": ("telegram-macos", 2919, 6, 18741, 2572),
        }
        for target, (database, instances, rules, evidence, functions) in expected.items():
            runs = self.rows(database, "MATCH (r:PatternExtractionRun {target: $target}) RETURN properties(r) AS run", target=target)
            self.assertEqual(len(runs), 1, f"{target}: exactly one live run expected")
            run = runs[0]["run"]
            self.assertEqual(run["status"], "completed")
            self.assertEqual(run["extractorVersion"], "1.5.0")
            self.assertEqual(run["libraryVersion"], "3.0.0")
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
          WHERE i.scopeFnName = '_internal_updatePeerIsContact'
          RETURN i.rolesJson AS roles, i.derivationJson AS derivation,
                 collect(DISTINCT e.role) AS rolesApplied, count(x) AS evidenceCount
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

    def test_swift_first_extractor_primitive_overlay_is_present(self):
        database = "telegram-macos"
        self.assertEqual(self.rows(database, "MATCH (n:System) RETURN count(n) AS n")[0]["n"], 158073)
        self.assertEqual(self.rows(database, "MATCH (n:SystemPrimitive) RETURN count(n) AS n")[0]["n"], 158073)
        self.assertEqual(self.rows(database, "MATCH (c:Call) WHERE c.systemPrimitive = true RETURN count(c) AS n")[0]["n"], 158073)
        families = {row["f"]: row["n"] for row in self.rows(database, "MATCH (c:Call {systemPrimitive:true}) RETURN c.primitiveFamily AS f, count(c) AS n")}
        self.assertEqual(families, {"collection": 129325, "numeric": 10375, "core": 9685, "string": 8688})
        self.assertEqual(self.rows(database, "MATCH ()-[r:RECEIVER_CALL]->() RETURN count(r) AS n")[0]["n"], 31686)
        self.assertEqual(self.rows(database, "MATCH ()-[r:LEXICAL_NEXT]->() RETURN count(r) AS n")[0]["n"], 1074103)
        sample = self.rows(database, "MATCH (c:Call {name:'append'}) WHERE c.systemPrimitive=true AND c.receiverRoot IS NOT NULL RETURN c.primitiveName AS name, c.receiverRoot AS root, c.primitiveEvidence AS evidence LIMIT 1")
        self.assertEqual(sample[0]["name"], "append")
        self.assertTrue(sample[0]["root"])
        self.assertIn(sample[0]["evidence"], {"stdlib-api-name", "builtin-receiver"})

    def test_old_file_results_were_removed(self):
        self.assertFalse((extract.DEFAULT_DATA_ROOT / "pattern-extract").exists())
        self.assertFalse((extract.DEFAULT_DATA_ROOT / "pattern-extract" / "web-ts" / "instances.jsonl").exists())


if __name__ == "__main__":
    unittest.main()
