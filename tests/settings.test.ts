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
