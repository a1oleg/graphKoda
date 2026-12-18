import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';
import { collectionTileImage, collectionTileBackCells } from './localCoordinateDrawio.mjs';

test('collection backs extend outside the unchanged front tile bounds', () => {
  const doc = new DOMParser().parseFromString(`<root>${collectionTileBackCells('tile', 'group', 60, 0, 100, 40).join('')}</root>`, 'application/xml');
  const layers = Array.from(doc.getElementsByTagName('mxGeometry'));
  assert.deepEqual(layers.map(n => Number(n.getAttribute('x'))), [46, 53]);
  assert.deepEqual(layers.map(n => Number(n.getAttribute('y'))), [-14, -7]);
  assert.ok(layers.every(n => n.getAttribute('width') === '100' && n.getAttribute('height') === '40'));
  assert.ok(decodeURIComponent(collectionTileImage()).includes("H 100 V 49"));
});

test('Fisher extraction splits index access and marks collection arguments and returns', () => {
  const payload = JSON.parse(fs.readFileSync(new URL('../tmp/fisher-yates/extracted.json', import.meta.url)));
  const partsOf = id => [payload.nodes.find(node => node.stableId === id),
    ...payload.semanticEntities.filter(node => node.props.ownerStableId === id)]
    .filter(Boolean)
    .sort((left, right) => left.props.partOrder - right.props.partOrder);
  const read = payload.nodes.find(n => n.props.label === 'indexed field value');
  const parts = partsOf(read.stableId);
  assert.deepEqual(parts.map(p => p.props.tile_text), ['alphabet', '[', 'current', '.index', ']']);
  assert.ok(parts[3].props.tile_labels.includes('FieldAccess'));
  const arg = payload.nodes.find(n => n.labels.includes('ArgumentOccurrence') && n.props.diaName === 'alphabet');
  assert.ok(arg.labels.includes('Collection'));
  const returned = payload.nodes.find(n => n.labels.includes('Return') && n.props.action_text_raw?.includes('return alphabet'));
  assert.ok(partsOf(returned.stableId)[1].props.tile_labels.includes('Collection'));
});
