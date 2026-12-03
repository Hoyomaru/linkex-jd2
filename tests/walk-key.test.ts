import { test } from 'node:test';
import assert from 'node:assert/strict';
import { walkKey } from '../src/shared/walk.ts';
import { linkexBridgeCancelWalk } from '../src/background/linkex-bridge.ts';

test('共有全体と、その中のフォルダの読み込みは別の印になる', () => {
  assert.equal(walkKey('t'), 't');
  assert.equal(walkKey('t', []), 't');
  assert.notEqual(walkKey('t', ['a']), walkKey('t'));
  // 名前の区切りと取り違えない（「a/b」というフォルダと、a の中の b は別）
  assert.notEqual(walkKey('t', ['a/b']), walkKey('t', ['a', 'b']));
});

test('フォルダの読み込みを止めても、同じ共有のほかの読み込みは止めない（ページの中の印が walkKey と同じ）', () => {
  const g = globalThis as any;
  g.window = g;
  delete g.__linkexJd2WalkCancel;
  linkexBridgeCancelWalk('t', ['a', 'b']);
  assert.deepEqual(Object.keys(g.__linkexJd2WalkCancel), [walkKey('t', ['a', 'b'])]);
  linkexBridgeCancelWalk('t');
  assert.equal(walkKey('t') in g.__linkexJd2WalkCancel, true);
});
