import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyFailure,
  clockText,
  nextCheckText,
  applySuccess,
  dueWatches,
  newWatch,
  nextCheckAt,
  normalizeWatches,
  sharesToAdd,
  shouldAutoStart,
  WATCH_RETRY_MS,
  type WatchedShare,
} from '../src/shared/share-watch.ts';
import type { WalkedFile } from '../src/shared/walk.ts';

const HOUR = 3_600_000;
const file = (id: string, folders: string[] = [], size: number | null = 10): WalkedFile => ({
  id,
  name: `${id}.mp4`,
  size,
  hash: `h${id}`,
  folders,
});

test('登録した時点の中身を基準にし、何も新着にしない', () => {
  const w = newWatch('t1', { shareName: '共有', files: [file('1'), file('2')] }, 'start', 100);
  assert.deepEqual(w.knownIds, ['1', '2']);
  assert.deepEqual(w.pending, []);
  assert.equal(w.mode, 'start');
  assert.equal(w.addedAt, 100);
  assert.equal(w.checkedAt, 100);
});

test('全部が1つのフォルダの下なら、そのフォルダを覚える（保存先で共有名の段を飛ばすため）', () => {
  assert.equal(newWatch('t', { shareName: 's', files: [file('1', ['A']), file('2', ['A', 'b'])] }, 'add', 0).topFolder, 'A');
  assert.equal(newWatch('t', { shareName: 's', files: [file('1', ['A']), file('2')] }, 'add', 0).topFolder, null);
  assert.equal(newWatch('t', { shareName: 's', files: [] }, 'add', 0).topFolder, null);
});

test('基準に無いファイルだけを新着にし、基準に足す', () => {
  const w = newWatch('t1', { shareName: '共有', files: [file('1')] }, 'start', 0);
  const r = applySuccess(w, { shareName: '共有', files: [file('1'), file('2'), file('3', [], null)] }, 50);
  assert.deepEqual(
    r.fresh.map((f) => f.id),
    ['2', '3'],
  );
  assert.deepEqual(r.watch.knownIds, ['1', '2', '3']);
  assert.equal(r.watch.checkedAt, 50);
  assert.deepEqual(r.watch.lastFound, { at: 50, count: 2, bytes: 10 });
});

test('新着がなければ、前に見つけた記録はそのまま', () => {
  const w = {
    ...newWatch('t1', { shareName: '共有', files: [file('1')] }, 'start', 0),
    lastFound: { at: 5, count: 1, bytes: 1 },
  };
  const r = applySuccess(w, { shareName: '共有', files: [file('1')] }, 50);
  assert.deepEqual(r.fresh, []);
  assert.deepEqual(r.watch.lastFound, { at: 5, count: 1, bytes: 1 });
});

test('共有から消えたファイルは基準から外す（読み切れたときだけ）', () => {
  const w = newWatch('t1', { shareName: '共有', files: [file('1'), file('2')] }, 'start', 0);
  assert.deepEqual(applySuccess(w, { shareName: '共有', files: [file('2')] }, 1).watch.knownIds, ['2']);
  const partial = applySuccess(
    w,
    { shareName: '共有', files: [file('2'), file('9')], truncated: { deepFolders: 1, pagedFolders: 0 } },
    1,
  );
  assert.deepEqual(
    partial.fresh.map((f) => f.id),
    ['9'],
  );
  assert.deepEqual(partial.watch.knownIds, ['1', '2', '9']);
});

test('知らせるだけなら、新着を「新着」に積む（同じファイルは重ねない）', () => {
  const w: WatchedShare = { ...newWatch('t1', { shareName: '共有', files: [] }, 'notify', 0), pending: [file('1')] };
  const r = applySuccess(w, { shareName: '共有', files: [file('1'), file('2')] }, 1);
  // 1 は登録の後に見つけて積んであるが、基準に入っていない（古い版の記録など）。重ねない
  assert.deepEqual(
    r.watch.pending.map((f) => f.id),
    ['1', '2'],
  );
});

test('追加する扱いなら、新着は積まない', () => {
  const w = newWatch('t1', { shareName: '共有', files: [] }, 'add', 0);
  assert.deepEqual(applySuccess(w, { shareName: '共有', files: [file('1')] }, 1).watch.pending, []);
});

test('読めたら前のエラーを消し、共有名を今の名前にする', () => {
  const w = applyFailure(newWatch('t1', { shareName: '古い名前', files: [] }, 'add', 0), 'だめ', 10);
  assert.equal(w.error, 'だめ');
  assert.equal(w.attemptAt, 10);
  assert.equal(w.checkedAt, 0);
  const ok = applySuccess(w, { shareName: '新しい名前', files: [] }, 20).watch;
  assert.equal(ok.error, undefined);
  assert.equal(ok.shareName, '新しい名前');
  assert.equal(ok.attemptAt, 20);
});

test('間隔が過ぎた共有から、古い順に確かめる', () => {
  const a = { ...newWatch('a', { shareName: 'a', files: [] }, 'add', 0), checkedAt: 2 * HOUR };
  const b = { ...newWatch('b', { shareName: 'b', files: [] }, 'add', 0), checkedAt: 1 * HOUR };
  const c = { ...newWatch('c', { shareName: 'c', files: [] }, 'add', 0), checkedAt: 4 * HOUR };
  assert.deepEqual(
    dueWatches([a, b, c], 3 * HOUR, 5 * HOUR).map((w) => w.token),
    ['b', 'a'],
  );
});

test('失敗した共有は、間隔を待たずに30分後に確かめ直す', () => {
  const w = applyFailure({ ...newWatch('a', { shareName: 'a', files: [] }, 'add', 0), checkedAt: 0 }, 'x', 3 * HOUR);
  assert.equal(dueWatches([w], 3 * HOUR, 3 * HOUR + WATCH_RETRY_MS - 1).length, 0);
  assert.equal(dueWatches([w], 3 * HOUR, 3 * HOUR + WATCH_RETRY_MS).length, 1);
  assert.equal(nextCheckAt(w, 3 * HOUR), 3 * HOUR + WATCH_RETRY_MS);
});

test('次に確かめる時刻は、最後に確かめた時刻＋間隔', () => {
  const w = { ...newWatch('a', { shareName: 'a', files: [] }, 'add', 0), checkedAt: HOUR, attemptAt: HOUR };
  assert.equal(nextCheckAt(w, 3 * HOUR), 4 * HOUR);
});

test('新着の保存先: 覚えたフォルダの下は共有名の段を飛ばし、ほかは共有名の下に置く', () => {
  const w = newWatch('t1', { shareName: '共有', files: [file('1', ['A'])] }, 'add', 0);
  const shares = sharesToAdd(w, [file('2', ['A', 'x']), file('3', ['B']), file('4')]);
  assert.deepEqual(
    shares.map((s) => [s.token, s.shareName, Boolean(s.collapseRoot), s.files.map((f) => f.id)]),
    [
      ['t1', '共有', true, ['2']],
      ['t1', '共有', false, ['3', '4']],
    ],
  );
  const flat = newWatch('t1', { shareName: '共有', files: [file('1')] }, 'add', 0);
  assert.deepEqual(
    sharesToAdd(flat, [file('2', ['B'])]).map((s) => [Boolean(s.collapseRoot), s.files.length]),
    [[false, 1]],
  );
  assert.deepEqual(sharesToAdd(flat, []), []);
});

test('追加して自動で開始するのは、全部終わったときと、一度も開始していないときだけ', () => {
  assert.equal(shouldAutoStart(undefined), true);
  assert.equal(shouldAutoStart({ paused: true, message: '停止中', updatedAt: 0 }), true);
  assert.equal(shouldAutoStart({ paused: true, status: 'finished', message: '', updatedAt: 0 }), true);
  // 利用者が止めた・JD2 につながらないなどで止まったときは、勝手に始めない
  assert.equal(shouldAutoStart({ paused: true, status: 'paused', message: '', updatedAt: 0 }), false);
  assert.equal(shouldAutoStart({ paused: true, status: 'stopped', message: '', updatedAt: 0 }), false);
  // 動いていれば始め直さない（足した件はそのまま拾われる）
  assert.equal(shouldAutoStart({ paused: false, status: 'running', message: '', updatedAt: 0 }), false);
});

test('保存されていた形をそろえる（壊れた件は捨て、足りない値は補う）', () => {
  const ws = normalizeWatches([
    { token: 'a', shareName: 'A', mode: 'notify', knownIds: ['1', 2], addedAt: 5, pending: [file('9'), { id: 3 }] },
    { token: 'b', mode: 'weird' },
    { shareName: 'no token' },
    null,
    { token: 'a', shareName: '重複' },
  ]);
  assert.equal(ws.length, 2);
  assert.deepEqual(ws[0].knownIds, ['1']);
  assert.deepEqual(
    ws[0].pending.map((f) => f.id),
    ['9'],
  );
  assert.equal(ws[0].mode, 'notify');
  assert.equal(ws[1].token, 'b');
  assert.equal(ws[1].mode, 'start');
  assert.equal(ws[1].shareName, 'b');
  assert.equal(ws[1].topFolder, null);
  assert.deepEqual(normalizeWatches('x'), []);
});

test('時刻の書き方: 今日なら時:分、ほかの日は月/日を付ける', () => {
  const now = new Date(2026, 11, 6, 15, 0).getTime();
  assert.equal(clockText(new Date(2026, 11, 6, 9, 5).getTime(), now), '9:05');
  assert.equal(clockText(new Date(2026, 11, 5, 23, 59).getTime(), now), '12/5 23:59');
});

test('次に読む予定の書き方', () => {
  const now = new Date(2026, 11, 6, 15, 0).getTime();
  const w = { ...newWatch('a', { shareName: 'a', files: [] }, 'add', now - HOUR), checkedAt: now - HOUR };
  assert.equal(nextCheckText(w, 3 * HOUR, now), '次は 17:00 ごろ');
  assert.equal(nextCheckText(w, HOUR, now), 'まもなく読み直します');
  const failed = applyFailure(w, 'x', now);
  assert.equal(nextCheckText(failed, 3 * HOUR, now), '15:30 ごろ読み直します');
});
