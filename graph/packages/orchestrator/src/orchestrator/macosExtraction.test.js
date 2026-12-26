import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildMacosExtractArgs,
  getMacosExtractionPlan,
  validateMacosExtractRequest,
  validateMacosImportRequest,
} from './macosExtraction.js';

test('macOS extraction request normalizes scope flags into extractor argv', () => {
  const normalized = validateMacosExtractRequest({
    includeTests: true,
    includeGenerated: true,
    subpaths: ['packages/Loom', 'packages\\ChatUI', './submodules/telegram-ios/submodules/TelegramCore/Sources/UpdatePeers.swift'],
    limitFiles: 25,
  });
  assert.deepEqual(normalized, {
    includeTests: true, includeGenerated: true,
    subpaths: ['packages/Loom', 'packages/ChatUI', 'submodules/telegram-ios/submodules/TelegramCore/Sources/UpdatePeers.swift'],
    limitFiles: 25,
  });
  const built = buildMacosExtractArgs(normalized);
  assert.equal(built.command, process.execPath);
  assert.equal(built.args.includes('--include-tests'), true);
  assert.equal(built.args.includes('--include-generated'), true);
  assert.deepEqual(built.args.filter((_, index) => built.args[index - 1] === '--subpath'), normalized.subpaths);
  assert.equal(built.args[built.args.indexOf('--limit-files') + 1], '25');
  assert.equal(built.args.includes('--max-old-space-size=3584'), true);
  assert.equal(built.args.includes('--expose-gc'), true);
});

test('macOS extraction defaults are production scope with no debug cap', () => {
  assert.deepEqual(validateMacosExtractRequest({}), {
    includeTests: false, includeGenerated: false, subpaths: [], limitFiles: null,
  });
  assert.throws(() => validateMacosExtractRequest({ includeTests: 'yes' }), /includeTests must be a boolean/);
  assert.throws(() => validateMacosExtractRequest({ includeGenerated: 1 }), /includeGenerated must be a boolean/);
  assert.throws(() => validateMacosExtractRequest({ subpaths: 'packages/Loom' }), /subpaths must be an array/);
  assert.throws(() => validateMacosExtractRequest({ subpaths: ['../telegram-tt'] }), /repo-relative/);
  assert.throws(() => validateMacosExtractRequest({ subpaths: ['C:\\GitHub\\telegram-macos'] }), /repo-relative/);
  assert.throws(() => validateMacosExtractRequest({ limitFiles: 0 }), /limitFiles must be an integer/);
  assert.throws(() => validateMacosExtractRequest({ unknownFlag: true }), /Invalid request: unsupported macOS extraction option/);
});

test('macOS import request validates and bounds batchSize', () => {
  assert.deepEqual(validateMacosImportRequest({}), { batchSize: 100000 });
  assert.deepEqual(validateMacosImportRequest({ batchSize: 50000 }), { batchSize: 50000 });
  assert.throws(() => validateMacosImportRequest({ batchSize: 999 }), /batchSize must be an integer/);
  assert.throws(() => validateMacosImportRequest({ batchSize: 500001 }), /batchSize must be an integer/);
  assert.throws(() => validateMacosImportRequest({ batchSize: 1.5 }), /batchSize must be an integer/);
  assert.throws(() => validateMacosImportRequest({ database: 'neo4j' }), /Invalid request: unsupported macOS import option/);
});

test('macOS extraction plan exposes isolated paths, defaults and reference metrics', () => {
  const plan = getMacosExtractionPlan();
  assert.equal(plan.ok, true);
  assert.equal(plan.database, 'telegram-macos');
  assert.notEqual(plan.database, 'neo4j');
  assert.equal(plan.defaultScope.includeTests, false);
  assert.equal(plan.defaultScope.includeGenerated, false);
  assert.deepEqual(plan.defaultScope.subpaths, []);
  assert.equal(plan.defaultScope.limitFiles, null);
  assert.equal(plan.limits.defaultImportBatchSize, 100000);
  assert.equal(plan.referenceFullRun.files, 10844);
  assert.equal(plan.referenceFullRun.nodes, 3556586);
  assert.equal(plan.referenceFullRun.relationships, 7434611);
  assert.equal(plan.referenceFullRun.callCallsResolved, 289161);
  assert.equal(plan.referenceFullRun.neo4jNodes, 3556588);
  assert.equal(plan.referenceFullRun.neo4jRelationships, 7434611);
  assert.equal(plan.endpoints.import, '/api/actions/macos/import');
  assert.equal(plan.endpoints.neo4jStatus, '/api/macos/neo4j/status');
});
