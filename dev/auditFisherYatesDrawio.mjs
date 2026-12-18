import fs from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const file = fileURLToPath(new URL('../graph/draw/generated/Fisher-Yates.drawio', import.meta.url));
const server = fileURLToPath(new URL('../../drawio-inspector/src/mcp.mjs', import.meta.url));
const client = new Client({ name: 'fisher-layout-audit', version: '1.0.0' });
const prefix = 'examples/fisher-yates/src/shuffle.ts:';
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server] }));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: { file, mode: 'rendered', limit: 500, ...args } },
      undefined, { timeout: 180000 });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.structuredContent;
  };
  const region = await call('inspect_region', { stableId: `${prefix}25:1:29:3:for`, padding: 10000 });
  const validation = await call('validate_geometry', {});
  if (region.truncated || validation.truncated) throw new Error('Incomplete MCP report');
  const vertex = (suffix, label) => region.elements.find(e => e.kind === 'vertex'
    && e.stableId === prefix + suffix && (label === undefined || e.label === label));
  const start = vertex('5:7:32:1:flow-start', 'Start');
  const entry = vertex('25:1:29:3:for', 'for');
  const initial = vertex('16:6:16:13', 'current');
  const condition = vertex('25:8:25:25', '');
  const update = vertex('25:27:25:42', 'current.index');
  const returned = vertex('31:2:31:18:return', '');
  const getRandomReturn = vertex('36:2:36:21:return', '');
  const indexNode = vertex('35:8:35:19', 'randomIndex');
  const repeat = region.elements.find(e => e.kind === 'edge' && e.edgeType === 'REPEATS'
    && e.stableId === `${prefix}25:27:25:42`);
  const falseEdge = region.elements.find(e => e.kind === 'edge' && e.edgeType === 'FALSE'
    && e.stableId === `${prefix}25:8:25:25`);
  const falseRoute = falseEdge?.route || [];
  const initializationEdge = region.elements.find(e => e.kind === 'edge' && e.edgeType === 'NEXT'
    && e.stableId === `${prefix}25:1:29:3:for`);
  const initializationRoute = initializationEdge?.route || [];
  const parentIds = new Set(region.elements.map(e => e.parent));
  const namespace = entry.cellId.slice(0, entry.cellId.indexOf('-') + 1);
  const loopRight = Math.max(...region.elements.filter(e => e.kind === 'vertex'
    && e.cellId.startsWith(namespace) && !parentIds.has(e.cellId)
    && e.bounds.y >= condition.bounds.y - 100 && e.bounds.y <= update.bounds.y + update.bounds.height)
    .map(e => e.bounds.x + e.bounds.width));
  const center = e => e.bounds.x + e.bounds.width / 2;
  const constraints = [
    { id: 'forOnMainAxis', a: { cellId: entry.cellId }, b: { cellId: start.cellId }, relation: 'same-x-axis', tolerance: 2 },
    { id: 'initializationBeforeFor', a: { cellId: initial.cellId }, b: { cellId: entry.cellId }, relation: 'above' },
    { id: 'initializationOnMainAxis', a: { cellId: initial.cellId }, b: { cellId: start.cellId }, relation: 'same-x-axis', tolerance: 2 },
    { id: 'conditionToRight', a: { cellId: condition.cellId }, b: { cellId: entry.cellId }, relation: 'right-of' },
    { id: 'conditionAfterInitialization', a: { cellId: condition.cellId }, b: { cellId: initial.cellId }, relation: 'below' },
    { id: 'updateAfterCondition', a: { cellId: update.cellId }, b: { cellId: condition.cellId }, relation: 'below' },
    { id: 'returnBelowLoopOnMainAxis', a: { cellId: returned.cellId }, b: { cellId: update.cellId }, relation: 'below' },
    { id: 'returnBelowLoopOnMainAxis', a: { cellId: returned.cellId }, b: { cellId: start.cellId }, relation: 'same-x-axis', tolerance: 2 },
    { id: 'indexCreatedBeforeReturn', a: { cellId: indexNode.cellId }, b: { cellId: getRandomReturn.cellId }, relation: 'above' },
  ];
  const rowGroups = [
    { id: 'shuffleReturnMosaic', group: { cellId: returned.cellId }, expectedTexts: ['return(', 'alphabet', ')'], contiguous: true, tolerance: 0.5 },
    { id: 'getRandomReturnMosaic', group: { cellId: getRandomReturn.cellId }, expectedTexts: ['return(', 'randomIndex', ')'], contiguous: true, tolerance: 0.5 },
  ];
  const diagramRules = await call('validate_diagram', { options: { constraints, rowGroups } });
  const rulePasses = id => !diagramRules.findings.some(finding =>
    (finding.rule === 'position-constraint' && finding.constraintId === id)
    || (finding.rule === 'group-children-in-row' && finding.rowId === id));
  const checks = {
    collectionBracketsSystemPurple: (() => {
      const document = new DOMParser().parseFromString(fs.readFileSync(file, 'utf8'), 'application/xml');
      const brackets = Array.from(document.getElementsByTagName('mxCell')).filter(cell => ['[', ']'].includes(cell.getAttribute('value')));
      return brackets.length >= 4 && brackets.every(cell => {
        const style = decodeURIComponent(cell.getAttribute('style') || '');
        return style.includes('#E1D5E7') && style.includes('#9673A6')
          && region.elements.some(element => element.cellId === cell.getAttribute('id') && element.renderedVisible);
      });
    })(),
    alphabetStacksSolid: (() => {
      const document = new DOMParser().parseFromString(fs.readFileSync(file, 'utf8'), 'application/xml');
      const stacks = Array.from(document.getElementsByTagName('mxCell')).filter(cell =>
        cell.getAttribute('value') === 'alphabet' && (cell.getAttribute('style') || '').includes('image=data:image/svg+xml'));
      return stacks.filter(cell => decodeURIComponent(cell.getAttribute('style')).includes('translate(0 56)')).length >= 7
        && stacks.every(cell => {
        const style = decodeURIComponent(cell.getAttribute('style'));
        return !style.includes('sketch-fill')
          && region.elements.some(element => element.cellId === cell.getAttribute('id') && element.renderedVisible);
      });
    })(),
    setAtArgumentLabels: ['40:2:40:45', '41:2:41:36'].every(suffix => {
      const args = region.elements.filter(e => e.kind === 'edge' && e.edgeType === 'ARG' && e.stableId === prefix + suffix);
      return args.length === 2 && args.map(e => e.label).sort().join('|') === 'index|value'
        && args.every(e => e.renderedVisible);
    }),
    shuffleReturnMosaic: rulePasses('shuffleReturnMosaic'),
    getRandomReturnMosaic: rulePasses('getRandomReturnMosaic'),
    indexCreatedBeforeReturn: rulePasses('indexCreatedBeforeReturn'),
    forOnMainAxis: rulePasses('forOnMainAxis'),
    initializationBeforeFor: rulePasses('initializationBeforeFor'),
    initializationOnMainAxis: rulePasses('initializationOnMainAxis'),
    conditionToRight: rulePasses('conditionToRight'),
    forReachesGuard: initializationEdge?.target === condition.cellId
      && initializationRoute.length >= 2,
    repeatReturnsToGuard: repeat?.target === condition.cellId,
    fieldAssignedInBody: Boolean(vertex('26:4:26:43', 'current.value')),
    fieldEvaluatedFromAlphabet: region.elements.some(e => e.kind === 'edge' && e.edgeType === 'EVAL'
      && e.stableId === `${prefix}26:4:26:43` && e.renderedVisible),
    autoSetReturnHidden: !region.elements.some(e => e.kind === 'edge' && e.edgeType === 'ASSIGNS_VALUE'
      && e.stableId === 'flow:field-join:' + prefix + '3:62:3:110'
      && e.renderedVisible),
    indexedValueReturnsToSet: region.elements.some(e => e.kind === 'edge' && e.edgeType === 'ASSIGNS_VALUE'
      && e.stableId === prefix + '26:20:26:43' && e.renderedVisible),
    noDuplicateValueFrom: !region.elements.some(e => e.kind === 'edge' && e.edgeType === 'VALUE_FROM'
      && e.stableId === prefix + '26:4:26:43' && e.renderedVisible),
    falseLeavesLeft: falseRoute.length >= 2 && falseRoute[1].x < falseRoute[0].x
      && Math.abs(falseRoute[1].y - falseRoute[0].y) < 0.5,
    falseEntersFromAbove: falseRoute.length >= 2
      && falseRoute.at(-1).y > falseRoute.at(-2).y
      && Math.abs(falseRoute.at(-1).x - falseRoute.at(-2).x) < 0.5
      && Number(falseEdge.portStyle.entryY) === 0,
    falseDescendsOnMainAxis: falseRoute.length >= 3
      && falseRoute.every((point, index, points) => index === 0
        || Math.abs(point.y - points[index - 1].y) < 0.5
        || (Math.abs(point.x - center(start)) < 1 && Math.abs(points[index - 1].x - center(start)) < 1)),
    falseHasNoBacktracking: falseRoute.length >= 3
      && falseRoute.every((point, index, points) => index === 0
        || (point.x <= points[index - 1].x + 0.5 && point.y >= points[index - 1].y - 0.5)),
    conditionAfterInitialization: rulePasses('conditionAfterInitialization'),
    updateAfterCondition: rulePasses('updateAfterCondition'),
    returnBelowLoopOnMainAxis: rulePasses('returnBelowLoopOnMainAxis'),
    noNodeIntersections: !validation.findings.some(f => f.rule === 'edge-crosses-node'),
    repeatOutsideRight: repeat.route.some((point, index, points) => index > 0
      && Math.abs(point.x - points[index - 1].x) < 0.5 && point.x > loopRight
      && Math.abs(point.y - points[index - 1].y) > 100),
    noGeometryFindings: validation.totalFindings === 0,
  };
  const output = fileURLToPath(new URL('../tmp/fisher-yates/mcp-audit.json', import.meta.url));
  fs.mkdirSync(fileURLToPath(new URL('../tmp/fisher-yates', import.meta.url)), { recursive: true });
  fs.writeFileSync(output, JSON.stringify({ checks, region, validation }, null, 2));
  console.log(JSON.stringify({ checks, findings: validation.findings, output }, null, 2));
  if (Object.values(checks).some(ok => !ok)) process.exitCode = 1;
} finally {
  await client.close();
}
