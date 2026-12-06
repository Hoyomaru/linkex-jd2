import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings } from '../src/shared/settings.ts';

test('保存がなければ初期値を返す', () => {
  const s = normalizeSettings(undefined);
  assert.equal(s.jdUrl, 'http://127.0.0.1:3128');
  assert.equal(s.maxDownloads, 3);
  assert.deepEqual(s.accountsDisabled, []);
});

test('保存した値は初期値より優先し、足りない項目は初期値で補う', () => {
  const s = normalizeSettings({ maxDownloads: 7, notifications: false });
  assert.equal(s.maxDownloads, 7);
  assert.equal(s.notifications, false);
  assert.equal(s.parallelItems, 3);
});

test('使わなくなった設定は落とす', () => {
  const s = normalizeSettings({ rpcUrl: 'http://x', rpcSecret: 'y', pauseOnTrafficLimit: true }) as unknown as Record<
    string,
    unknown
  >;
  assert.equal('rpcUrl' in s, false);
  assert.equal('rpcSecret' in s, false);
  assert.equal('pauseOnTrafficLimit' in s, false);
});

test('数の設定は画面と同じ範囲に丸め、数でなければ初期値にする', () => {
  const s = normalizeSettings({ maxDownloads: 99, parallelItems: 0, prefetchItems: -2, apiIntervalMs: 'abc' });
  assert.equal(s.maxDownloads, 16);
  assert.equal(s.parallelItems, 1);
  assert.equal(s.prefetchItems, 0);
  assert.equal(s.apiIntervalMs, 300);
  // 小数は切り捨てる。数の形の文字（古い版や手で書いた値）は数として読む
  assert.equal(normalizeSettings({ maxDownloads: 2.7 }).maxDownloads, 2);
  assert.equal(normalizeSettings({ parallelItems: '4' }).parallelItems, 4);
  assert.equal(normalizeSettings({ maxDownloads: Number.NaN }).maxDownloads, 3);
});

test('型の違う設定は初期値にする（壊れた値で処理が止まらないように）', () => {
  const s = normalizeSettings({ directDownload: 'yes', jdUrl: 42, accountsDisabled: 'u1', notifications: false });
  assert.equal(s.directDownload, true);
  assert.equal(s.jdUrl, 'http://127.0.0.1:3128');
  assert.deepEqual(s.accountsDisabled, []);
  assert.equal(s.notifications, false);
  assert.deepEqual(normalizeSettings({ accountsDisabled: ['u1', 2, 'u3'] }).accountsDisabled, ['u1', 'u3']);
});

test('見張りの間隔は1〜24時間に丸め、無ければ3時間', () => {
  assert.equal(normalizeSettings({}).watchIntervalHours, 3);
  assert.equal(normalizeSettings({ watchIntervalHours: 0 }).watchIntervalHours, 1);
  assert.equal(normalizeSettings({ watchIntervalHours: 100 }).watchIntervalHours, 24);
  assert.equal(normalizeSettings({ watchIntervalHours: '6' }).watchIntervalHours, 6);
});
