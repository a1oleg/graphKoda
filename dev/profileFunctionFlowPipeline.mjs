import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = process.argv[2];
if (!output) throw new Error('Usage: node dev/profileFunctionFlowPipeline.mjs <output-directory> [--overwrite]');
const directory = path.resolve(output);
const overwrite = process.argv.includes('--overwrite');
if (fs.existsSync(directory) && !overwrite) {
  throw new Error('Output directory exists; pass --overwrite to replace this snapshot.');
}
fs.mkdirSync(directory, { recursive: true });
if (overwrite) {
  for (const name of ['summary.json', 'extract.cpuprofile', 'stage.duckdb', 'stage.duckdb.wal']) {
    fs.rmSync(path.join(directory, name), { force: true });
  }
}
const log = fs.createWriteStream(path.join(directory, 'pipeline.log'));
const started = performance.now();
// Match the orchestrator's extractor budget; retain an explicit caller override.
const inheritedNodeOptions = process.env.NODE_OPTIONS || '';
const heapOverride = inheritedNodeOptions.match(/(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s+)(\d+)/);
const nodeOptions = heapOverride ? inheritedNodeOptions : `${inheritedNodeOptions} --max-old-space-size=8192`.trim();
const nodeHeapLimitMb = heapOverride ? Number(heapOverride[1]) : 8192;
const cpuProfileArgs = process.env.GRAPH_EXTRACT_CPU_PROFILE === '1'
  ? ['--cpu-prof', `--cpu-prof-dir=${directory}`, '--cpu-prof-name=extract.cpuprofile']
  : [];
const extractorPath = path.join(root, 'graph/static-extract/ts/fromASTtoPreGraphFlow.ts');
const stagingPath = path.join(directory, 'stage.duckdb');
const parquetDir = path.join(directory, 'parquet');

function runPhase(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...process.env, NODE_OPTIONS: nodeOptions },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = '';
    let result;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { log.write(chunk); process.stderr.write(chunk); });
    child.stdout.on('data', chunk => {
      log.write(chunk);
      tail += chunk;
      let end;
      while ((end = tail.indexOf('\n')) >= 0) {
        const line = tail.slice(0, end);
        tail = tail.slice(end + 1);
        if (line.startsWith('{')) result = JSON.parse(line);
      }
    });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0 || !result?.ok) {
        reject(new Error(`Extractor phase failed (exit=${code}); see ${directory}`));
        return;
      }
      resolve(result);
    });
  });
}

async function main() {
  let report;
  try {
    const extraction = await runPhase([...cpuProfileArgs, '--import', 'tsx', extractorPath,
      '--output-format', 'duckdb', '--staging-path', stagingPath, '--parquet-dir', parquetDir, '--stage-only']);
    const { stageOnly: _stageOnly, ...extractionReport } = extraction;
    const finalization = await runPhase(['--import', 'tsx', extractorPath,
      '--output-format', 'duckdb', '--finalize-only', '--staging-path', stagingPath,
      '--parquet-dir', parquetDir, '--confirmed-provenance-id', extraction.provenance.id]);
    const finalizeSeconds = Math.round((extraction.handoffSeconds + finalization.finalizeSeconds) * 1000) / 1000;
    report = {
      version: 1,
      ...extractionReport,
      ok: true,
      counts: finalization.counts,
      stageSeconds: Math.round((extraction.stageSeconds + finalization.finalizeSeconds) * 1000) / 1000,
      canonicalizeSeconds: finalizeSeconds,
      finalizeSeconds,
      stageMetrics: finalization.stageMetrics,
      parquetBytes: finalization.parquetBytes,
      finalizationIsolated: true,
      nodeHeapLimitMb,
      commandWallSeconds: (performance.now() - started) / 1000,
      generatesAnnotations: false,
      writesNeo4j: false,
      memoryMeasurement: 'Process RSS at operation end, not a sampled peak.',
      cpuMeasurement: 'Process user+system CPU, including native workers; not per-thread attribution.',
      transportProfiling: process.env.GRAPH_EXTRACT_PROFILE_TRANSPORT === '1',
      transportMeasurement: 'Optional wall-time instrumentation per raw record adds overhead. Appender time includes binding conversions; flush/close are separate. These totals include metadata and canonical records, not only function bodies.',
      cpuProfiling: process.env.GRAPH_EXTRACT_CPU_PROFILE === '1',
      duckdbSettings: {
        memoryLimit: process.env.GRAPH_EXTRACT_DUCKDB_MEMORY_LIMIT || 'resolved by stage defaults',
        threads: process.env.GRAPH_EXTRACT_DUCKDB_THREADS || 'resolved by stage defaults',
      },
    };
  } finally {
    log.end();
  }
  fs.writeFileSync(path.join(directory, 'summary.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify({
    ok: true,
    report: path.join(directory, 'summary.json'),
    counts: report.counts,
    stageSeconds: report.stageSeconds,
    extractSeconds: report.extractSeconds,
    finalizeSeconds: report.finalizeSeconds,
  }));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
