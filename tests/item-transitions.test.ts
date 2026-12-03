import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimedCopies, failOutcome, removePlan, retryPatch } from '../src/shared/item-transitions.ts';
import { stateAfterDelete } from '../src/shared/scheduler.ts';
import type { QueueItem } from '../src/shared/queue.ts';

const MAX = 3;
const MAX_DELETE = 5;

function item(patch: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 't:f1',
    shareToken: 't',
    shareName: 's',
    sourceFileId: 'f1',
    name: 'a.mp4',
    size: 100,
    relDir: 's',
    outName: 'a.mp4',
    hash: null,
    state: 'pending',
    attempts: 0,
    addedAt: 0,
    updatedAt: 0,
    ...patch,
  };
}

/** コピーを持ったまま失敗で止まった件（削除の失敗を繰り返した・削除の前に打ち切られた） */
const strandedCopy = (patch: Partial<QueueItem> = {}) =>
  item({ state: 'error', attempts: MAX + 2, destFileId: 'c1', beforeIds: ['x1'], copyUid: 'u1', error: 'だめ', ...patch });

// ---------- 失敗の数え方（今までの決まりをそのまま固定する） ----------

test('保存前の件の失敗は、上限までは再試行待ち、上限でエラー', () => {
  const first = failOutcome(item({ state: 'pending' }), 'だめ', MAX, MAX_DELETE);
  assert.deepEqual(first.patch, { attempts: 1, error: 'だめ', state: 'retry', note: undefined });
  assert.equal(first.level, 'warn');
  assert.equal(first.pause, true);
  assert.match(first.log, /失敗（再試行します）: a\.mp4 — だめ/);

  const last = failOutcome(item({ state: 'retry', attempts: MAX - 1 }), 'だめ', MAX, MAX_DELETE);
  assert.equal(last.patch.state, 'error');
  assert.equal(last.level, 'error');
  assert.match(last.log, /^エラー: a\.mp4/);
});

test('コピーがある件の失敗は、コピーを消してからやり直す（待たずに次へ）', () => {
  const o = failOutcome(item({ state: 'copied', destFileId: 'c1', beforeIds: [] }), 'URLが出ない', MAX, MAX_DELETE);
  assert.equal(o.patch.state, 'deleting');
  assert.equal(o.patch.note, '失敗したコピーを削除します');
  assert.equal(o.pause, false);
});

test('コピーの削除が何度も失敗したら、コピーの印を持ったままエラーで止める', () => {
  const o = failOutcome(item({ state: 'deleting', destFileId: 'c1', attempts: MAX + 1 }), '消せない', MAX, MAX_DELETE);
  assert.equal(o.patch.state, 'error');
  // 印は残す（後で「再試行」「外す」したときに消せるように）
  assert.equal('destFileId' in o.patch, false);
});

test('JD2 に渡した後のコピー削除の失敗は、別に数え、上限で残したまま見届けに進む', () => {
  const handed = item({ state: 'deleting', destFileId: 'c1', jdId: 'j1', attempts: 0 });
  const again = failOutcome(handed, '消せない', MAX, MAX_DELETE);
  assert.deepEqual(again.patch, { deleteAttempts: 1, note: 'コピーの削除をやり直します（消せない）' });
  assert.equal(again.pause, true);

  const giveUp = failOutcome({ ...handed, deleteAttempts: MAX_DELETE - 1 }, '消せない', MAX, MAX_DELETE);
  assert.equal(giveUp.patch.state, 'downloading');
  assert.equal(giveUp.patch.destFileId, undefined);
  assert.equal('destFileId' in giveUp.patch, true);
  assert.equal(giveUp.pause, false);
  assert.match(giveUp.log, /5回削除できなかった/);
});

// ---------- 再試行 ----------

test('失敗・省略していない件は再試行しない', () => {
  assert.equal(retryPatch(item({ state: 'downloading' }), new Set()), null);
  assert.equal(retryPatch(item({ state: 'copied', destFileId: 'c1' }), new Set()), null);
});

test('コピーのない失敗の件は、最初からやり直す（今までどおり）', () => {
  const p = retryPatch(item({ state: 'error', attempts: MAX, error: 'だめ', note: 'メモ' }), new Set());
  assert.ok(p);
  assert.equal(p.state, 'retry');
  assert.equal(p.attempts, 0);
  assert.equal(p.error, undefined);
  assert.equal(p.note, undefined);
  assert.equal(p.force, undefined);
});

test('省略した件をやり直すときは、重複の判定を外す', () => {
  assert.equal(retryPatch(item({ state: 'skipped' }), new Set())?.force, true);
});

test('コピーを持ったまま失敗した件を再試行すると、コピーを消してから保存し直す（取り残さない）', () => {
  const stranded = strandedCopy({ jdId: 'j1' });
  const p = retryPatch(stranded, new Set());
  assert.ok(p);
  assert.equal(p.state, 'deleting');
  assert.equal(p.requeueAfterDelete, true);
  assert.equal(p.attempts, 0);
  // 消し終えたら待機中に戻る（JD2 に渡した印が残っていると見届けに進んでしまう）
  const after = stateAfterDelete({ ...stranded, ...p }, MAX);
  assert.equal(after.state, 'pending');
});

test('保存前からあったファイルを指している件は、消さずに印だけ外してやり直す', () => {
  const p = retryPatch(strandedCopy({ beforeIds: ['c1'] }), new Set());
  assert.ok(p);
  assert.equal(p.state, 'retry');
  assert.equal(p.destFileId, undefined);
  assert.equal('destFileId' in p, true);
  assert.equal(p.beforeIds, undefined);
});

test('ほかの件のコピーと重なるファイルは、消さずに印だけ外してやり直す', () => {
  const p = retryPatch(strandedCopy(), new Set(['c1']));
  assert.equal(p?.state, 'retry');
  assert.equal(p?.destFileId, undefined);
});

test('保存前の一覧がない件のコピーは、確かめられないので消さない', () => {
  const p = retryPatch(strandedCopy({ beforeIds: undefined }), new Set());
  assert.equal(p?.state, 'retry');
  assert.equal(p?.destFileId, undefined);
});

// ---------- 一覧から外す ----------

test('外すとき、保存〜削除の途中の件は外さない', () => {
  const items = [item({ id: 'a', state: 'copied', destFileId: 'c1' }), item({ id: 'b', state: 'pending' })];
  const plan = removePlan(items, new Set(['a', 'b']));
  assert.deepEqual(plan.remove, ['b']);
  assert.equal(plan.patches.size, 0);
});

test('コピーを持ったまま失敗した件を外すときは、コピーを消してから外す', () => {
  const items = [strandedCopy({ id: 'a' }), item({ id: 'b', state: 'error' })];
  const plan = removePlan(items, new Set(['a', 'b']));
  assert.deepEqual(plan.remove, ['b']);
  assert.ok(plan.patches.has('a'));
  const p = plan.patches.get('a') ?? {};
  assert.equal(p.state, 'deleting');
  assert.equal(p.removeAfterDelete, true);
  assert.equal(p.requeueAfterDelete, undefined);
  assert.equal(p.jdId, undefined);
});

test('消してよいか確かめられないコピーの件は、そのまま外す（ファイルは消さない）', () => {
  const items = [strandedCopy({ id: 'a', beforeIds: ['c1'] }), strandedCopy({ id: 'b', destFileId: 'c2' })];
  // b のコピー c2 を a も指している、という形も作る
  items.push(strandedCopy({ id: 'c', destFileId: 'c2' }));
  const plan = removePlan(items, new Set(['a', 'c']));
  assert.deepEqual(plan.remove.sort(), ['a', 'c']);
  assert.equal(plan.patches.size, 0);
});

test('ほかの件のコピーとして決まっているファイル（自分の件は除く）', () => {
  const items = [item({ id: 'a', destFileId: 'c1' }), item({ id: 'b', destFileId: 'c2' }), item({ id: 'c' })];
  assert.deepEqual([...claimedCopies(items, 'a')], ['c2']);
});

test('外すためにコピーを消していた件は、アカウントが変わっても待機中に戻さない（またダウンロードしない）', async () => {
  const { resetAfterSwitch, REMOVE_RELEASED_ERROR } = await import('../src/shared/scheduler.ts');
  const removing = item({ state: 'deleting', destFileId: 'c1', beforeIds: [], copyUid: 'u1', removeAfterDelete: true });
  const p = resetAfterSwitch(removing);
  assert.equal(p.state, 'error');
  assert.equal(p.error, REMOVE_RELEASED_ERROR);
  assert.equal(p.destFileId, undefined);
  assert.equal(p.removeAfterDelete, undefined);
  // もう一度「外す」を押すと、コピーの印がないのですぐ外れる
  const plan = removePlan([{ ...removing, ...p }], new Set([removing.id]));
  assert.deepEqual(plan.remove, [removing.id]);
});

test('再試行すると、外す途中の印も外す', () => {
  const p = retryPatch(item({ state: 'error', removeAfterDelete: true }), new Set());
  assert.equal('removeAfterDelete' in (p ?? {}), true);
  assert.equal(p?.removeAfterDelete, undefined);
});
