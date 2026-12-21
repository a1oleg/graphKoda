import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';

const root = fileURLToPath(new URL('../', import.meta.url));

test('full DuckDB Fisher run keeps the same canonical node properties without flat aliases', async () => {
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  const project = fs.mkdtempSync(path.join(root, 'tmp', 'graphkoda-fisher-full-'));
  try {
    fs.mkdirSync(path.join(project, 'src'));
    for (const file of ['shuffle.ts', 'main.ts']) {
      fs.copyFileSync(path.join(root, 'examples/fisher-yates/src', file), path.join(project, 'src', file));
    }
    fs.writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        types: [],
        skipLibCheck: true,
      },
      include: ['src/**/*.ts'],
    }));
    const staging = path.join(project, 'stage.duckdb');
    const parquet = path.join(project, 'parquet');
    const stdout = execFileSync(process.execPath, [
      '--import', 'tsx',
      path.join(root, 'graph/static-extract/ts/fromASTtoPreGraphFlow.ts'),
      '--output-format', 'duckdb',
      '--staging-path', staging,
      '--parquet-dir', parquet,
    ], {
      cwd: root,
      env: { ...process.env, graphKoda_SOURCE_ROOT: project },
      stdio: 'pipe',
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    const summary = JSON.parse(stdout.trim().split(/\r?\n/).pop());
    assert.equal(summary.ok, true);
    if (process.env.GRAPH_EXTRACT_FINALIZE_IN_PROCESS === '1') {
      assert.equal(summary.finalizationIsolated, undefined);
    } else {
      assert.equal(summary.finalizationIsolated, true, 'full DuckDB finalization must run after the extraction process exits');
    }
    assert.ok(summary.counts.canonicalEntities > 0);
    assert.ok(summary.counts.canonicalRelationships > 0);

    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    try {
      const sqlPath = path.join(parquet, 'nodes.parquet').replaceAll('\\', '/').replaceAll("'", "''");
      const result = await connection.runAndReadAll(
        `SELECT props_json FROM read_parquet('${sqlPath}') WHERE stable_id = 'src/shuffle.ts:10:8:10:16'`,
      );
      const rows = result.getRows();
      assert.equal(rows.length, 1, 'the initial alphabet node must exist in the full run');
      const props = JSON.parse(rows[0][0]);
      assert.deepEqual(
        Object.keys(props).filter(key => JSON.stringify(props[key]).includes('Ж')).sort(),
        ['action_text_raw', 'operation_value_text', 'render_parts_json'],
      );
      assert.equal(props.actionTextRaw, undefined);
      assert.equal(props.value_operation_syntax, undefined);
      assert.equal(props.stableId, undefined);
      assert.equal(props.action_text_raw,
        "alphabet = ['А', 'Б', 'В', 'Г', 'Д', 'Е', 'Ё', 'Ж']");
      assert.equal(props.operation_value_text,
        "['А', 'Б', 'В', 'Г', 'Д', 'Е', 'Ё', 'Ж']");
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});
