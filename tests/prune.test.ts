import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepOnlyKeys } from '../src/shared/prune.ts';

test('残すキーだけを残し、捨てた数を返す', () => {
  const m = new Map([
    ['a', 1],
    ['b', 2],
    ['c', 3],
  ]);
  assert.equal(keepOnlyKeys(m, new Set(['b', 'x'])), 2);
  assert.deepEqual([...m.keys()], ['b']);
  assert.equal(keepOnlyKeys(m, new Set(['b'])), 0);
  assert.equal(keepOnlyKeys(m, new Set()), 1);
  assert.equal(m.size, 0);
});
