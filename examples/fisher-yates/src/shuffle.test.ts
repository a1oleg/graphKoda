import assert from 'node:assert/strict';
import test from 'node:test';
import { shuffle } from './shuffle.js';

test('shuffle preserves the eight letters from its actual starting set', () => {
  assert.deepEqual(shuffle().sort(), ['А', 'Б', 'В', 'Г', 'Д', 'Е', 'Ё', 'Ж'].sort());
});
