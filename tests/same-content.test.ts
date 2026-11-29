import { test } from 'node:test';
import assert from 'node:assert/strict';
import { laterCopies } from '../src/shared/files.ts';

const f = (id: string, hash: string | null) => ({ id, hash });

test('同じ中身が前に出てきたファイルの ID を返す（最初の1件は残す）', () => {
  assert.deepEqual([...laterCopies([f('a', 'x'), f('b', 'y'), f('c', 'x'), f('d', 'x')])], ['c', 'd']);
});

test('中身のハッシュが分からないファイルは比べない', () => {
  assert.deepEqual([...laterCopies([f('a', null), f('b', null)])], []);
});

test('重複がなければ空', () => {
  assert.deepEqual([...laterCopies([f('a', 'x'), f('b', 'y')])], []);
});
