import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canFindCopy, copyFromOtherAccount, resetAfterSwitch, sameStage } from '../src/shared/scheduler.ts';
import type { QueueItem } from '../src/shared/queue.ts';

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
    state: 'copying',
    attempts: 0,
    addedAt: 0,
    updatedAt: 0,
    beforeIds: ['x1', 'x2'],
    copyStartedAt: 1000,
    copyUid: 'u1',
    ...patch,
  };
}

test('保存の途中で切り替えの片付けに待機中へ戻された件は、同じ段階の続きとみなさない', () => {
  const started = item();
  const reset = { ...started, ...resetAfterSwitch(started) };
  assert.equal(sameStage(started, reset), false);
});

test('キューから外された件は、同じ段階の続きとみなさない', () => {
  assert.equal(sameStage(item({ state: 'pending' }), undefined), false);
});

test('保存し直して始まりの時刻が変わった件は、同じ段階の続きとみなさない', () => {
  assert.equal(sameStage(item(), item({ copyStartedAt: 2000 })), false);
});

test('コピーの決まり直し（別のファイル）も、同じ段階の続きとみなさない', () => {
  assert.equal(sameStage(item({ state: 'copied', destFileId: 'c1' }), item({ state: 'copied', destFileId: 'c2' })), false);
});

test('メモや更新時刻が変わっただけなら、同じ段階の続き', () => {
  assert.equal(sameStage(item(), item({ note: '待ち', updatedAt: 5 })), true);
});

test('保存したアカウントと今のアカウントが違えば、コピーを探したり消したりしない', () => {
  assert.equal(copyFromOtherAccount(item({ copyUid: 'u1' }), 'u2'), true);
  assert.equal(copyFromOtherAccount(item({ copyUid: 'u1' }), 'u1'), false);
});

test('どちらかのアカウントが分からないときは、違うとは決めない', () => {
  assert.equal(copyFromOtherAccount(item({ copyUid: undefined }), 'u2'), false);
  assert.equal(copyFromOtherAccount(item({ copyUid: 'u1' }), null), false);
});

test('保存前の一覧がない件は、コピーを探さない（ルートの全部が新しく見えて、利用者のファイルを取り違えるため）', () => {
  assert.equal(canFindCopy(item({ beforeIds: undefined })), false);
  assert.equal(canFindCopy(item({ beforeIds: [] })), true);
});

test('切り替えの片付けでは、保存したアカウントの印も外す', () => {
  assert.equal(resetAfterSwitch(item()).copyUid, undefined);
  assert.equal('copyUid' in resetAfterSwitch(item({ jdId: 'j1', state: 'deleting' })), true);
});
