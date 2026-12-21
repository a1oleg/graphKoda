import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildExtractCommand,
  buildExtractStageCommand,
  buildFinalizeStageCommand,
  getExtractPlan,
  getExtractPreflight,
  getExtractStageMeasurements,
  normalizePreserveAnnotations,
} from './graphExtract.js';

test('scoped imports preserve annotations by default', () => {
  assert.equal(getExtractPlan().scopedFuncImport.preserveAnnotations.default, true);
  assert.equal(normalizePreserveAnnotations(undefined), true);
  assert.equal(normalizePreserveAnnotations(true), true);
});

test('scoped imports accept an explicit annotation replacement option', () => {
  assert.equal(normalizePreserveAnnotations(false), false);
  assert.equal(normalizePreserveAnnotations('false'), false);
  assert.equal(normalizePreserveAnnotations('0'), false);
});

test('extract preflight describes concrete runner dependencies', () => {
  const preflight = getExtractPreflight({ mode: 'func' });
  assert.equal(preflight.ok, true);
  assert.equal(preflight.mode, 'func');
  assert.equal(preflight.checks.importer.ready, true);
  assert.equal(preflight.checks.npmScript.name, 'graph:extract:func');
  assert.deepEqual(preflight.checks.python.modules, ['duckdb', 'neo4j']);
  assert.equal(typeof preflight.process.ready, 'boolean');
});

test('extract arguments never pass through a command shell', () => {
  const hostileStableId = 'src/a.ts:1:0:2:1 & echo injected';
  const command = buildExtractCommand('func', ['--fn-stable-id', hostileStableId]);

  assert.equal(command.command, process.execPath);
  assert.match(command.args[0], /dev[\\/]runGraphExtract\.mjs$/u);
  assert.deepEqual(command.args.slice(1), ['func', '--fn-stable-id', hostileStableId]);
});

test('stage pipeline plan exposes both phases and measurement references', () => {
  const plan = getExtractPlan().stagePipeline;
  assert.equal(plan.routes.status, 'GET /api/extract/stage/status');
  assert.equal(plan.routes.extract, 'POST /api/actions/run-extract-stage');
  assert.equal(plan.routes.finalize, 'POST /api/actions/finalize-extract-stage');
  assert.equal(plan.routes.stop, 'POST /api/actions/stop-extract');
  assert.equal(plan.measurements.report, 'dev/rustExtractorPilot.md');
  const measurements = getExtractStageMeasurements();
  assert.equal(measurements.fullTelegram.rawEntities, 2694660);
  assert.equal(measurements.fullTelegram.canonicalEntities, 1807907);
  assert.equal(measurements.fullTelegram.canonicalRelationships, 5041450);
  assert.equal(measurements.fullTelegram.catalogDifferences, 0);
  assert.equal(measurements.fullTelegram.isolatedStageSeconds, 937.899);
  assert.equal(measurements.fullTelegram.observedInProcessFinalizeSeconds, 596.3);
});

test('stage phase commands are built as argv and never through a shell', () => {
  const stagingPath = 'tmp/stage path/function-flow.duckdb';
  const parquetDir = 'tmp/stage path/function-flow-parquet';
  const extract = buildExtractStageCommand({ stagingPath, parquetDir, metadataOnly: true, heapMb: 8192 });
  assert.equal(extract.command, process.execPath);
  assert.ok(extract.args.includes('--stage-only'));
  assert.ok(extract.args.includes('--metadata-only'));
  assert.ok(extract.args.includes('--max-old-space-size=8192'));
  assert.ok(extract.args.includes(stagingPath));
  assert.ok(extract.args.includes(parquetDir));

  const hostileProvenance = 'provenance & echo injected';
  const finalize = buildFinalizeStageCommand({ stagingPath, parquetDir, confirmedProvenanceId: hostileProvenance, heapMb: 2048 });
  assert.equal(finalize.command, process.execPath);
  assert.ok(finalize.args.includes('--finalize-only'));
  assert.ok(finalize.args.includes('--confirmed-provenance-id'));
  assert.ok(finalize.args.includes(hostileProvenance));
  assert.ok(finalize.args.includes('--max-old-space-size=2048'));
});
