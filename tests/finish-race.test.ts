import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasWaiting, mayFinish } from '../src/shared/scheduler.ts';
import type { QueueItem } from '../src/shared/queue.ts';

const item = (state: QueueItem['state']): QueueItem => ({
  id: state,
  shareToken: 't',
  shareName: 's',
  sourceFileId: 'f',
  name: 'a.mp4',
  size: 1,
  relDir: 's',
  outName: 'a.mp4',
  hash: null,
  state,
  attempts: 0,
  addedAt: 0,
  updatedAt: 0,
});

test('終わりと決めた後に「開始」が押されていたら、終わりにしない（開始を上書きして止めない）', () => {
  assert.equal(mayFinish({ paused: false, updatedAt: 1001 }, 1000), false);
});

test('終わりと決めた後に一時停止されていたら、終わりにしない（一時停止のまま）', () => {
  assert.equal(mayFinish({ paused: true, updatedAt: 900 }, 1000), false);
});

test('決めた後に誰も書いていなければ、終わりにする', () => {
  assert.equal(mayFinish({ paused: false, updatedAt: 999 }, 1000), true);
});

test('終わりを書いた後に、待ちの件（追加・再試行）があれば動かし続ける', () => {
  assert.equal(hasWaiting([item('done'), item('pending')]), true);
  assert.equal(hasWaiting([item('done'), item('retry')]), true);
  assert.equal(hasWaiting([item('done'), item('error'), item('skipped')]), false);
});
