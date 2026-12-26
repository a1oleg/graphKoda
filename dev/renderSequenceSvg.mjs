#!/usr/bin/env node
// Pure deterministic SVG renderer for a sequence-view/v1 JSON document.
// No graph access, no clocks, no randomness: the same view renders byte-for-byte
// identically.
//
// Usage:
//   node dev/renderSequenceSvg.mjs <view.json> <out.svg>

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FONT = 'Segoe UI, Inter, Arial, sans-serif';
const MONO = 'Cascadia Mono, Consolas, monospace';
const C = {
  bg: '#f8fafc',
  paper: '#ffffff',
  ink: '#0f172a',
  muted: '#64748b',
  line: '#cbd5e1',
  call: '#334155',
  return: '#94a3b8',
  candidate: '#c2410c',
  entry: '#6d28d9',
  processInk: '#5b21b6',
  processFill: '#f5f3ff',
  processBorder: '#c4b5fd',
  processBand: '#ede9fe',
  functionInk: '#1e40af',
  functionFill: '#eff6ff',
  functionBorder: '#93c5fd',
  functionBand: '#e0f2fe',
  border: '#e2e8f0',
  gold: '#d97706',
};

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const textWidth = (text, fontSize) => String(text).length * fontSize * 0.56;
const wrapText = (text, maxChars) => {
  const words = String(text).replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!words.length) return [''];
  const lines = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > maxChars && current) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
};
const clipMiddle = (text, maxChars) => {
  const value = String(text);
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1)}…`;
};
const compactArchitecture = (value) => String(value || '').replace(/^src\//, '');
const fitGroupLabel = (group, width) => {
  const full = compactArchitecture(group.architecturePath);
  const parts = full.split('/');
  const candidates = [full, parts.slice(-2).join('/'), parts.slice(-1).join('/')];
  return candidates.find((candidate) => textWidth(candidate, 10.5) <= width - 14) || candidates[candidates.length - 1];
};

function markerDef(id, color) {
  return `<marker id="${id}" markerWidth="10" markerHeight="10" refX="8.5" refY="5" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M 0 0 L 10 5 L 0 10 z" fill="${color}"/>
    </marker>`;
}

function roundedRect(x, y, width, height, fill, stroke, radius = 10, extra = '') {
  return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${width.toFixed(1)}" height="${height.toFixed(1)}" rx="${radius}" fill="${fill}" stroke="${stroke}" ${extra}/>`;
}

export function renderSequenceSvg(view) {
  const axes = view.axes || [];
  const indexById = new Map(axes.map((axis) => [axis.blockId, axis.index]));
  const margin = 64;
  const laneWidth = 138;
  const width = Math.max(1180, margin * 2 + axes.length * laneWidth);
  const center = (axisIndex) => margin + axisIndex * laneWidth + laneWidth / 2;
  const axisX = (blockId) => center(indexById.get(blockId));
  const bodyWidth = width - margin * 2;
  const parts = [];
  const defs = [];

  const title = view.target?.label || view.target?.name || 'sequence';
  const callCount = view.summary?.callEvents ?? 0;
  const returnCount = view.summary?.returnEvents ?? 0;
  const processAxes = axes.filter((axis) => axis.kind === 'process');
  const functionAxes = axes.filter((axis) => axis.kind === 'function');

  // ---- Header ------------------------------------------------------------
  parts.push(`<text x="${margin}" y="53" font-family="${FONT}" font-size="29" font-weight="700" fill="${C.ink}">${esc(title)} <tspan fill="${C.muted}" font-weight="400">· sequence diagram</tspan></text>`);
  parts.push(`<text x="${margin}" y="79" font-family="${FONT}" font-size="12.5" fill="${C.muted}">Deterministic projection from the fact graph · block layer ${esc(view.context?.blockRuleSetVersion || '')} · snapshot ${esc(view.context?.snapshotId || '')}</text>`);
  parts.push(`<text x="${width - margin}" y="51" text-anchor="end" font-family="${FONT}" font-size="12.5" font-weight="600" fill="${C.ink}">${processAxes.length} caller processes · ${functionAxes.length} function blocks</text>`);
  parts.push(`<text x="${width - margin}" y="72" text-anchor="end" font-family="${MONO}" font-size="11" fill="${C.muted}">${callCount} calls · ${returnCount} returns · max depth ${view.context?.maxCallDepth ?? ''}</text>`);
  parts.push(`<text x="${width - margin}" y="89" text-anchor="end" font-family="${MONO}" font-size="10.5" fill="${C.muted}">${esc(view.viewId || '')}</text>`);

  let cursor = 108;
  const groupTop = cursor;
  const groupHeight = 39;
  for (const group of view.groups || []) {
    const indexes = group.axisIds.map((id) => indexById.get(id)).filter((item) => item !== undefined);
    if (!indexes.length) continue;
    const minIndex = Math.min(...indexes);
    const maxIndex = Math.max(...indexes);
    const x = margin + minIndex * laneWidth + 4;
    const w = (maxIndex - minIndex + 1) * laneWidth - 8;
    const isProcess = group.section === 'process';
    const fill = isProcess ? C.processBand : C.functionBand;
    const ink = isProcess ? C.processInk : C.functionInk;
    const border = isProcess ? C.processBorder : C.functionBorder;
    parts.push(roundedRect(x, groupTop, w, groupHeight, fill, border, 8));
    const kindText = `${isProcess ? 'PROCESSES' : 'FUNCTIONS'} · ${indexes.length} · architecture block`;
    parts.push(`<text x="${(x + w / 2).toFixed(1)}" y="${groupTop + 14}" text-anchor="middle" font-family="${FONT}" font-size="9.6" font-weight="700" letter-spacing="0.45" fill="${ink}">${esc(kindText)}</text>`);
    parts.push(`<text x="${(x + w / 2).toFixed(1)}" y="${groupTop + 29}" text-anchor="middle" font-family="${FONT}" font-size="10.5" fill="${ink}">${esc(fitGroupLabel(group, w))}</text>`);
  }
  cursor = groupTop + groupHeight + 10;
  const headerTop = cursor;
  const headerHeight = 66;

  for (const axis of axes) {
    const cx = center(axis.index);
    const isProcess = axis.kind === 'process';
    const isTarget = axis.role === 'target-function';
    const fill = isProcess ? C.processFill : C.functionFill;
    const border = isTarget ? C.gold : isProcess ? C.processBorder : C.functionBorder;
    const ink = isProcess ? C.processInk : C.functionInk;
    parts.push(roundedRect(cx - laneWidth / 2 + 7, headerTop, laneWidth - 14, headerHeight, fill, border, 11, isTarget ? 'stroke-width="1.8"' : ''));
    const kindLabel = isProcess ? 'PROCESS' : axis.role === 'target-function' ? 'FUNCTION · TARGET' : 'FUNCTION';
    parts.push(`<text x="${cx.toFixed(1)}" y="${headerTop + 15}" text-anchor="middle" font-family="${FONT}" font-size="8.6" font-weight="700" letter-spacing="0.8" fill="${ink}">${esc(kindLabel)}</text>`);
    let labelSize = 13.2;
    const maxLabelWidth = laneWidth - 26;
    while (textWidth(axis.label, labelSize) > maxLabelWidth && labelSize > 9.5) labelSize -= 0.3;
    parts.push(`<text x="${cx.toFixed(1)}" y="${headerTop + 34}" text-anchor="middle" font-family="${FONT}" font-size="${labelSize.toFixed(1)}" font-weight="700" fill="${C.ink}">${esc(clipMiddle(axis.label, 30))}</text>`);
    let subline = isProcess ? 'process block' : 'function block';
    if (axis.shared) subline += ` · shared ${axis.processCount}`;
    if (axis.contextOnly) subline = 'function · context-only';
    if (axis.isLargeFunction && !axis.contextOnly) subline += ' · large';
    let subSize = 9.4;
    while (textWidth(subline, subSize) > maxLabelWidth && subSize > 7.5) subSize -= 0.2;
    parts.push(`<text x="${cx.toFixed(1)}" y="${headerTop + 51}" text-anchor="middle" font-family="${FONT}" font-size="${subSize.toFixed(1)}" fill="${C.muted}">${esc(subline)}</text>`);
    // Tiny line number footer under the header for provenance.
    const lineText = axis.startLine != null ? `L${axis.startLine}` : '';
    if (lineText) {
      parts.push(`<text x="${cx + laneWidth / 2 - 15}" y="${headerTop + 63}" text-anchor="end" font-family="${MONO}" font-size="8.2" fill="${C.muted}">${esc(lineText)}</text>`);
    }
  }
  cursor = headerTop + headerHeight;
  const headerBottom = cursor;

  // ---- Prepare rows (layout first, so lifelines know where to stop) ------
  const rows = [];
  const addEntries = () => {
    if (!view.entries?.length) return;
    rows.push({ type: 'section-entry' });
    for (const entry of view.entries) {
      const text = `${entry.label}  ·  L${entry.sourceLine ?? '?'}`;
      const lines = wrapText(text, 82);
      const firstBaseline = 16;
      const lastBaseline = firstBaseline + (lines.length - 1) * 15;
      const arrowOffset = lastBaseline + 11;
      rows.push({
        type: 'entry',
        event: entry,
        lines,
        top: 0,
        height: arrowOffset + 12,
        firstBaseline,
        arrowOffset,
      });
    }
    rows.push({ type: 'section-spacer', beforeCall: true });
  };
  addEntries();
  if (view.events?.length) {
    rows.push({ type: 'section-call' });
    for (const event of view.events) {
      if (event.kind === 'return') {
        rows.push({
          type: 'return',
          event,
          lines: [],
          top: 0,
          height: 26,
          firstBaseline: 10,
          arrowOffset: 18,
        });
        continue;
      }
      const suffix = event.candidate ? '  ·  candidate' : '';
      const text = `${event.label}  ·  L${event.sourceLine ?? '?'}${suffix}`;
      const lines = wrapText(text, 82);
      const firstBaseline = 16;
      const lastBaseline = firstBaseline + (lines.length - 1) * 15;
      const arrowOffset = lastBaseline + 11;
      rows.push({
        type: 'call',
        event,
        lines,
        top: 0,
        height: arrowOffset + 12,
        firstBaseline,
        arrowOffset,
      });
    }
  }

  // Section header / spacer sizes and y positions.
  let y = headerBottom + 22;
  for (const row of rows) {
    if (row.type === 'section-entry') {
      row.top = y;
      row.height = 26;
      y += row.height;
    } else if (row.type === 'section-call') {
      y += 8;
      row.top = y;
      row.height = 30;
      y += row.height;
    } else if (row.type === 'section-spacer') {
      row.top = y;
      row.height = 14;
      y += row.height;
    } else {
      row.top = y;
      y += row.height;
    }
  }
  const rowsBottom = y;
  const footerTop = rowsBottom + 22;
  const height = footerTop + 144;

  // ---- Background, defs, lifelines --------------------------------------
  parts.unshift(`<rect width="${width}" height="${height}" fill="${C.bg}"/>`);
  defs.push(markerDef('arrow-call', C.call));
  defs.push(markerDef('arrow-return', C.return));
  defs.push(markerDef('arrow-entry', C.entry));
  defs.push(markerDef('arrow-candidate', C.candidate));

  // Section strips behind row areas.
  const entrySection = rows.find((row) => row.type === 'section-entry');
  const firstEntry = rows.find((row) => row.type === 'entry');
  const lastEntry = [...rows].reverse().find((row) => row.type === 'entry');
  const callSection = rows.find((row) => row.type === 'section-call');
  if (entrySection && firstEntry && lastEntry) {
    parts.push(roundedRect(margin - 20, entrySection.top - 6, width - 2 * (margin - 20), lastEntry.top + lastEntry.height - entrySection.top + 8, '#fbf9ff', '#ede9fe', 12));
  }
  if (callSection) {
    parts.push(roundedRect(margin - 20, callSection.top - 6, width - 2 * (margin - 20), rowsBottom - callSection.top + 10, C.paper, C.border, 12));
  }

  // Lifelines.
  const lifeBottom = rowsBottom + 10;
  for (const axis of axes) {
    const cx = center(axis.index);
    parts.push(`<line x1="${cx.toFixed(1)}" y1="${headerBottom}" x2="${cx.toFixed(1)}" y2="${lifeBottom}" stroke="${C.line}" stroke-width="1.2" stroke-dasharray="4 6"/>`);
    parts.push(`<circle cx="${cx.toFixed(1)}" cy="${headerBottom}" r="3" fill="${axis.kind === 'process' ? C.processBorder : C.functionBorder}"/>`);
  }

  // ---- Section captions --------------------------------------------------
  if (entrySection) {
    parts.push(`<text x="${margin - 12}" y="${entrySection.top + 17}" font-family="${FONT}" font-size="12.5" font-weight="700" letter-spacing="0.6" fill="${C.entry}">ENTRY CONTEXT</text>`);
    parts.push(`<text x="${width - margin + 12}" y="${entrySection.top + 17}" text-anchor="end" font-family="${FONT}" font-size="11" fill="${C.muted}">caller process blocks · static per-source ordering · not a runtime chronology</text>`);
  }
  if (callSection) {
    parts.push(`<text x="${margin - 12}" y="${callSection.top + 20}" font-family="${FONT}" font-size="12.5" font-weight="700" letter-spacing="0.6" fill="${C.functionInk}">CALL SEQUENCE</text>`);
    parts.push(`<text x="${width - margin + 12}" y="${callSection.top + 20}" text-anchor="end" font-family="${FONT}" font-size="11" fill="${C.muted}">depth-first lexical call order · line / column tie-break · static partial semantics</text>`);
  }

  // ---- Rows --------------------------------------------------------------
  const drawLineArrow = (x1, x2, yCoord, className, markerId, color, dash = '', widthPx = 1.6) => {
    const dx = x2 >= x1 ? 1 : -1;
    // Leave a tiny gap around the arrowhead so it sits on the lifeline.
    const endX = x2 - dx * 1;
    let d;
    if (Math.abs(x2 - x1) < 3) {
      // Self-message loop.
      d = `M ${x1.toFixed(1)} ${yCoord.toFixed(1)} C ${(x1 + 44).toFixed(1)} ${yCoord.toFixed(1)}, ${(x1 + 44).toFixed(1)} ${(yCoord + 18).toFixed(1)}, ${x1.toFixed(1)} ${(yCoord + 18).toFixed(1)}`;
    } else {
      d = `M ${x1.toFixed(1)} ${yCoord.toFixed(1)} L ${endX.toFixed(1)} ${yCoord.toFixed(1)}`;
    }
    parts.push(`<path class="${className}" d="${d}" fill="none" stroke="${color}" stroke-width="${widthPx}" ${dash ? `stroke-dasharray="${dash}"` : ''} marker-end="url(#${markerId})"/>`);
  };
  const drawLabel = (lines, midX, firstBaselineY, color, size = 12.4, weight = 400, italic = false) => {
    if (!lines.length) return;
    const widest = Math.max(...lines.map((line) => textWidth(line, size)));
    const boxWidth = widest + 12;
    const lineHeight = 15;
    parts.push(roundedRect(midX - boxWidth / 2, firstBaselineY - size - 1, boxWidth, lines.length * lineHeight + 4, C.bg, C.bg, 4));
    lines.forEach((line, index) => {
      parts.push(`<text x="${midX.toFixed(1)}" y="${(firstBaselineY + index * lineHeight).toFixed(1)}" text-anchor="middle" font-family="${FONT}" font-size="${size}" font-weight="${weight}" ${italic ? 'font-style="italic"' : ''} fill="${color}">${esc(line)}</text>`);
    });
  };

  for (const row of rows) {
    if (row.type === 'entry') {
      const fromX = axisX(row.event.fromBlockId);
      const toX = axisX(row.event.toBlockId);
      const midX = (fromX + toX) / 2;
      const arrowY = row.top + row.arrowOffset;
      drawLineArrow(fromX, toX, arrowY, 'seq-entry-arrow', 'arrow-entry', C.entry, '', 1.6);
      drawLabel(row.lines, midX, row.top + row.firstBaseline, C.ink, 12.1, 500);
      parts.push(`<text x="${margin - 32}" y="${arrowY + 4}" text-anchor="end" font-family="${MONO}" font-size="10.5" font-weight="700" fill="${C.entry}">${esc(row.event.number)}</text>`);
    } else if (row.type === 'call') {
      const fromX = axisX(row.event.fromBlockId);
      const toX = axisX(row.event.toBlockId);
      const midX = (fromX + toX) / 2;
      const arrowY = row.top + row.arrowOffset;
      const candidate = Boolean(row.event.candidate);
      drawLineArrow(fromX, toX, arrowY, candidate ? 'seq-candidate-arrow' : 'seq-call-arrow',
        candidate ? 'arrow-candidate' : 'arrow-call',
        candidate ? C.candidate : C.call, candidate ? '6 3' : '', 1.7);
      drawLabel(row.lines, midX, row.top + row.firstBaseline, candidate ? C.candidate : C.ink, 12.3, 500);
      parts.push(`<text x="${margin - 32}" y="${arrowY + 4}" text-anchor="end" font-family="${MONO}" font-size="10.5" font-weight="700" fill="${C.functionInk}">${esc(row.event.number)}</text>`);
    } else if (row.type === 'return') {
      const fromX = axisX(row.event.fromBlockId);
      const toX = axisX(row.event.toBlockId);
      const midX = (fromX + toX) / 2;
      const arrowY = row.top + row.arrowOffset;
      drawLineArrow(fromX, toX, arrowY, 'seq-return-arrow', 'arrow-return', C.return, '5 4', 1.15);
      parts.push(`<text x="${midX.toFixed(1)}" y="${row.top + row.firstBaseline}" text-anchor="middle" font-family="${FONT}" font-size="10.2" font-style="italic" fill="${C.return}">return</text>`);
    }
  }

  // ---- Legend / footer ---------------------------------------------------
  const legendY = footerTop;
  parts.push(`<line x1="${margin}" y1="${legendY - 6}" x2="${width - margin}" y2="${legendY - 6}" stroke="${C.border}" stroke-width="1"/>`);
  const lx = margin;
  parts.push(`<line x1="${lx}" y1="${legendY + 14}" x2="${lx + 44}" y2="${legendY + 14}" stroke="${C.call}" stroke-width="1.7" marker-end="url(#arrow-call)"/>`);
  parts.push(`<text x="${lx + 54}" y="${legendY + 18}" font-family="${FONT}" font-size="11.2" fill="${C.ink}">lexical call</text>`);
  parts.push(`<line x1="${lx + 180}" y1="${legendY + 14}" x2="${lx + 224}" y2="${legendY + 14}" stroke="${C.return}" stroke-width="1.2" stroke-dasharray="5 4" marker-end="url(#arrow-return)"/>`);
  parts.push(`<text x="${lx + 234}" y="${legendY + 18}" font-family="${FONT}" font-size="11.2" fill="${C.ink}">return</text>`);
  parts.push(`<line x1="${lx + 310}" y1="${legendY + 14}" x2="${lx + 354}" y2="${legendY + 14}" stroke="${C.candidate}" stroke-width="1.7" stroke-dasharray="6 3" marker-end="url(#arrow-candidate)"/>`);
  parts.push(`<text x="${lx + 364}" y="${legendY + 18}" font-family="${FONT}" font-size="11.2" fill="${C.ink}">candidate dispatch</text>`);
  parts.push(roundedRect(lx + 520, legendY + 4, 24, 16, C.functionBand, C.functionBorder, 4));
  parts.push(`<text x="${lx + 552}" y="${legendY + 18}" font-family="${FONT}" font-size="11.2" fill="${C.ink}">architecture-block group band (path-derived)</text>`);
  parts.push(roundedRect(lx + 900, legendY + 4, 24, 16, C.processBand, C.processBorder, 4));
  parts.push(`<text x="${lx + 932}" y="${legendY + 18}" font-family="${FONT}" font-size="11.2" fill="${C.ink}">process-context band</text>`);
  parts.push(roundedRect(lx + 1112, legendY + 3, 24, 18, C.functionFill, C.gold, 5, 'stroke-width="1.7"'));
  parts.push(`<text x="${lx + 1144}" y="${legendY + 18}" font-family="${FONT}" font-size="11.2" fill="${C.ink}">target function block</text>`);

  const noteClauses = [
    'Order: calls are expanded depth-first in lexical source order (line, column); message numbers 1, 1.1, … are syntactic, not runtime timestamps.',
    'Entry messages E1… are alternative static caller contexts, sorted by architecture path → process label → source line; their order is not a runtime chronology.',
    'A static graph does not assert conditions, loops, async interleavings or return values. Candidate edges are marked orange.',
    `View ${view.viewId} · view signature ${view.signature} · block signature ${view.context?.blockSignature || ''} · built from snapshot ${view.context?.snapshotId || ''}.`,
  ];
  noteClauses.forEach((note, index) => {
    parts.push(`<text x="${margin}" y="${legendY + 46 + index * 18}" font-family="${FONT}" font-size="10.8" fill="${index === noteClauses.length - 1 ? C.muted : C.muted}">${esc(note)}</text>`);
  });

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)} static sequence diagram">`,
    `<title>${esc(title)} — static sequence diagram</title>`,
    `<desc>Deterministic sequence view rendered from Neo4j-derived process traces and diagram blocks. Snapshot ${esc(view.context?.snapshotId || '')}; view ${esc(view.viewId || '')}.</desc>`,
    `<defs>${defs.join('')}</defs>`,
    ...parts,
    `</svg>`,
    '',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const input = process.argv[2];
  const output = process.argv[3];
  if (!input || !output) {
    console.error('Usage: node dev/renderSequenceSvg.mjs <view.json> <out.svg>');
    process.exit(1);
  }
  const view = JSON.parse(fs.readFileSync(input, 'utf8'));
  fs.writeFileSync(output, renderSequenceSvg(view), 'utf8');
  console.error(`[sequence-svg] ${output}`);
}
