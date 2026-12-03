import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ITEM_TRANSIENT_LIMIT_MS, itemTransientStep } from '../src/shared/scheduler.ts';

const MIN = 60_000;

test('ほかの呼び出しは通っているのに、その件だけ一時的な失敗が続いたら、件の失敗として数える', () => {
  // 0分にこの件が初めて失敗。その後もほかの件は成功し続けている（成功の時刻が毎回新しくなる）
  let since: number | undefined;
  let giveUp = false;
  for (let now = 0; now <= ITEM_TRANSIENT_LIMIT_MS + MIN && !giveUp; now += 10_000) {
    const step = itemTransientStep(since, now, now - 1);
    since = step.since;
    giveUp = step.giveUp;
  }
  assert.equal(giveUp, true);
});

test('Linkex 全体が応えていないあいだは、件の失敗に数えない（全体の一時停止に任せる）', () => {
  const step = itemTransientStep(0, ITEM_TRANSIENT_LIMIT_MS * 2, -1);
  assert.equal(step.giveUp, false);
});

test('続いた時間が上限に届くまでは待つ', () => {
  const first = itemTransientStep(undefined, 5 * MIN, 5 * MIN + 1);
  assert.equal(first.since, 5 * MIN);
  assert.equal(itemTransientStep(first.since, 5 * MIN + ITEM_TRANSIENT_LIMIT_MS - 1, 9e15).giveUp, false);
  assert.equal(itemTransientStep(first.since, 5 * MIN + ITEM_TRANSIENT_LIMIT_MS, 9e15).giveUp, true);
});
