import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crumbPath } from '../src/shared/share-crumbs.ts';

test('パンくずが見つからなければ、今のフォルダは分からない', () => {
  assert.equal(crumbPath([]), null);
});

test('いちばん上にいるときは空の並び', () => {
  assert.deepEqual(crumbPath([['すべてのファイル']]), []);
});

test('先頭（すべてのファイル）を除き、いちばん長い並び（省略のない写し）を使う', () => {
  assert.deepEqual(
    crumbPath([
      ['すべてのファイル', 'A', '…', 'D'],
      ['すべてのファイル', 'A', 'B', 'C', 'D'],
    ]),
    ['A', 'B', 'C', 'D'],
  );
});

test('前後の空白は除く', () => {
  assert.deepEqual(crumbPath([[' すべてのファイル ', ' A ']]), ['A']);
});

test('途中が「…」で省かれた並びは、同じ長さでも使わない', () => {
  const full = ['すべてのファイル', 'A', 'B', 'C', 'D'];
  const cut = ['すべてのファイル', '…', 'B', 'C', 'D'];
  assert.deepEqual(crumbPath([cut, full]), ['A', 'B', 'C', 'D']);
  assert.deepEqual(crumbPath([full, cut]), ['A', 'B', 'C', 'D']);
  assert.equal(crumbPath([cut]), null);
  assert.equal(crumbPath([['すべてのファイル', '...', 'D']]), null);
});

test('空の名前があるのは読み違いなので、分からないとする', () => {
  assert.equal(crumbPath([['すべてのファイル', '', 'B']]), null);
});
