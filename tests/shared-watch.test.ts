import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSharedWatcher } from '../src/shared/shared-watch.ts';
import { sleep } from '../src/shared/async.ts';

class Frozen extends Error {}

test('同じタブを見張る呼び出しがいくつあっても、確かめるのは1本', async () => {
  let checks = 0;
  const w = createSharedWatcher<number>(
    async () => {
      checks++;
      return false;
    },
    10,
    () => new Frozen(),
  );
  const a = w.watch(1);
  const b = w.watch(1);
  const c = w.watch(1);
  await sleep(55);
  a.stop();
  b.stop();
  c.stop();
  // 3本ばらばらなら15回ほどになる
  assert.equal(checks >= 1 && checks <= 8, true, `checks=${checks}`);
  assert.equal(w.size(1), 0);
});

test('凍結に気づいたら、見張っている呼び出しを全部失敗にする', async () => {
  let frozen = false;
  const w = createSharedWatcher<number>(
    async () => frozen,
    5,
    () => new Frozen(),
  );
  const a = w.watch(1);
  const b = w.watch(1);
  frozen = true;
  await assert.rejects(a.promise, Frozen);
  await assert.rejects(b.promise, Frozen);
  a.stop();
  b.stop();
});

test('全部止めたら確かめるのをやめる', async () => {
  let checks = 0;
  const w = createSharedWatcher<number>(
    async () => {
      checks++;
      return false;
    },
    5,
    () => new Frozen(),
  );
  w.watch(1).stop();
  const before = checks;
  await sleep(30);
  assert.equal(checks, before);
});

test('知らせを受けたら、次の周期を待たずに確かめる', async () => {
  let frozen = false;
  const w = createSharedWatcher<number>(
    async () => frozen,
    60_000,
    () => new Frozen(),
  );
  const a = w.watch(7);
  frozen = true;
  w.trigger(7);
  await assert.rejects(a.promise, Frozen);
  a.stop();
  // 見張っていないタブの知らせは何もしない
  w.trigger(8);
});

test('確かめが失敗しても、見張りは失敗にしない', async () => {
  const w = createSharedWatcher<number>(
    async () => {
      throw new Error('タブがない');
    },
    5,
    () => new Frozen(),
  );
  const a = w.watch(1);
  const result = await Promise.race([
    a.promise.then(
      () => 'rejected',
      () => 'rejected',
    ),
    sleep(30).then(() => 'alive'),
  ]);
  assert.equal(result, 'alive');
  a.stop();
});
