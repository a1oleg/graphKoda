#!/usr/bin/env node
// Build a deterministic sequence view from Neo4j, render it to SVG and PNG.
//
// Usage:
//   node dev/drawSequenceDiagram.mjs --name updateUser [--out-dir dev/sequence-diagrams]
//   node dev/drawSequenceDiagram.mjs --block-id <diagram-block-id> [...]

import fs from 'node:fs';
import path from 'node:path';
import neo4j from 'neo4j-driver';
import { buildSequenceView, resolveFunctionBlock } from './buildSequenceView.mjs';
import { renderSequenceSvg } from './renderSequenceSvg.mjs';

function readEnv() {
  return Object.fromEntries(
    fs.readFileSync('graph/.env', 'utf8')
      .split(/\r?\n/)
      .filter((line) => /^\s*[^#][^=]*=/.test(line))
      .map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index).trim(), line.slice(index + 1).trim().replace(/^['"]|['"]$/g, '')];
      }),
  );
}

const args = process.argv.slice(2);
const valueOf = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const name = valueOf('--name') || (args.includes('--block-id') ? undefined : 'updateUser');
const blockId = valueOf('--block-id');
const outDir = valueOf('--out-dir') || 'dev/sequence-diagrams';
const maxCallDepth = Number(valueOf('--max-call-depth') ?? process.env.SEQUENCE_VIEW_MAX_CALL_DEPTH ?? 2);
const noPng = args.includes('--no-png');

const env = readEnv();
const driver = neo4j.driver(
  env.NEO4J_URI,
  neo4j.auth.basic(env.NEO4J_USERNAME, env.NEO4J_PASSWORD),
  { connectionTimeout: 30_000 },
);
const session = driver.session({ database: env.NEO4J_DATABASE });

try {
  const resolved = await resolveFunctionBlock(session, { blockId, name });
  const view = await buildSequenceView(session, { targetBlockId: resolved.id, maxCallDepth });
  const safeName = view.target.label.replace(/[^A-Za-z0-9_.-]+/g, '-');
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, safeName);
  const viewPath = `${base}.view.json`;
  const svgPath = `${base}.sequence.svg`;
  const pngPath = `${base}.sequence.png`;
  const svg = renderSequenceSvg(view);
  fs.writeFileSync(viewPath, `${JSON.stringify(view, null, 2)}\n`, 'utf8');
  fs.writeFileSync(svgPath, svg, 'utf8');

  let pngBytes = null;
  if (!noPng) {
    const { chromium } = await import('playwright');
    const width = Number(/<svg[^>]*\bwidth="(\d+)"/.exec(svg)?.[1]);
    const height = Number(/<svg[^>]*\bheight="(\d+)"/.exec(svg)?.[1]);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      const inlineSvg = svg.replace(/^<\?xml[^>]*\?>\s*/, '');
      await page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${inlineSvg}</body></html>`,
        { waitUntil: 'load' },
      );
      await page.screenshot({ path: pngPath, fullPage: false, animations: 'disabled', timeout: 120_000 });
      pngBytes = fs.statSync(pngPath).size;
    } finally {
      await browser.close();
    }
  }

  console.log(JSON.stringify({
    viewId: view.viewId,
    signature: view.signature,
    targetBlockId: resolved.id,
    target: view.target,
    axisCount: view.axes.length,
    processAxes: view.summary.processAxes,
    functionAxes: view.summary.functionAxes,
    entryEvents: view.summary.entryEvents,
    callEvents: view.summary.callEvents,
    returnEvents: view.summary.returnEvents,
    axes: view.axes.map((axis) => ({ index: axis.index, kind: axis.kind, label: axis.label, role: axis.role })),
    files: { view: viewPath, svg: svgPath, png: pngPath },
    svgBytes: Buffer.byteLength(svg),
    pngBytes,
  }, null, 2));
} finally {
  await session.close();
  await driver.close();
}
