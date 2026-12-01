import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendWalked, type WalkedShare } from '../src/shared/queue-add.ts';
import type { QueueItem } from '../src/shared/queue.ts';
import type { WalkedFile } from '../src/shared/walk.ts';

const file = (id: string, name: string, hash: string | null, folders: string[] = [], size = 10): WalkedFile => ({
  id,
  name,
  size,
  hash,
  folders,
});
const share = (files: WalkedFile[], token = 't1', shareName = '共有'): WalkedShare => ({ token, shareName, files });

test('共有のファイルを、待機中の件としてキューの末尾に足す', () => {
  const items: QueueItem[] = [];
  const r = appendWalked(items, [share([file('1', 'a.mp4', 'h1', ['動画']), file('2', 'b.mp4', 'h2')])], [], 5);
  assert.deepEqual(r, { added: 2, addedBytes: 20, alreadyQueued: 0, sameContent: 0 });
  assert.deepEqual(
    items.map((i) => [i.id, i.relDir, i.outName, i.state, i.addedAt]),
    [
      ['t1:1', '共有\\動画', 'a.mp4', 'pending', 5],
      ['t1:2', '共有', 'b.mp4', 'pending', 5],
    ],
  );
});

test('同じ共有の同じファイルは、二度は入れない', () => {
  const items: QueueItem[] = [];
  appendWalked(items, [share([file('1', 'a.mp4', 'h1')])], [], 0);
  const r = appendWalked(items, [share([file('1', 'a.mp4', 'h1')])], [], 0);
  assert.equal(r.alreadyQueued, 1);
  assert.equal(items.length, 1);
});

test('中身が同じファイルは、名前やフォルダが違っても先に出てきた1件だけを入れる', () => {
  const items: QueueItem[] = [];
  const r = appendWalked(items, [share([file('1', 'a.mp4', 'h1', ['x']), file('2', 'copy.mp4', 'h1', ['y'])])], [], 0);
  assert.equal(r.added, 1);
  assert.equal(r.sameContent, 1);
  assert.equal(items[0].sourceFileId, '1');
});

test('ほかの共有でキューに入っている中身や、ダウンロード済みの中身は入れない', () => {
  const items: QueueItem[] = [];
  appendWalked(items, [share([file('1', 'a.mp4', 'h1')], 'tA')], [], 0);
  const r = appendWalked(items, [share([file('9', 'a.mp4', 'h1'), file('8', 'z.mp4', 'h9')], 'tB')], ['h9'], 0);
  assert.equal(r.added, 0);
  assert.equal(r.sameContent, 2);
});

test('省略した件の中身は、もう一度入れられる', () => {
  const items: QueueItem[] = [];
  appendWalked(items, [share([file('1', 'a.mp4', 'h1')], 'tA')], [], 0);
  items[0].state = 'skipped';
  const r = appendWalked(items, [share([file('2', 'a.mp4', 'h1')], 'tB')], [], 0);
  assert.equal(r.added, 1);
});

test('ハッシュが分からないファイルは、中身では比べない', () => {
  const items: QueueItem[] = [];
  const r = appendWalked(items, [share([file('1', 'a.mp4', null), file('2', 'b.mp4', null)])], [], 0);
  assert.equal(r.added, 2);
});

test('保存先の名前がぶつかるときは番号を付ける（大文字と小文字は区別しない）', () => {
  const items: QueueItem[] = [];
  appendWalked(items, [share([file('1', 'a.mp4', 'h1'), file('2', 'A.mp4', 'h2'), file('3', 'a.mp4', 'h3')])], [], 0);
  const names = items.map((i) => i.outName);
  assert.equal(names[0], 'a.mp4');
  assert.equal(new Set(names.map((n) => n.toLowerCase())).size, 3);
});
