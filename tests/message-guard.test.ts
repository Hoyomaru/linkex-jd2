import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTENT_SCRIPT_TYPES, fromExtensionContext, isCdnUrl, messageAllowed } from '../src/shared/message-guard.ts';

const self = { id: 'ext', pageOrigin: 'chrome-extension://ext/' };
const dashboard = { id: 'ext', url: 'chrome-extension://ext/dashboard.html', tab: { id: 1 } };
const popup = { id: 'ext', url: 'chrome-extension://ext/popup.html' };
const sharePage = { id: 'ext', url: 'https://www.linkex.io/f/abc', tab: { id: 2 } };

test('拡張機能のページ（専用ページ・ポップアップ）からは、どの種類も受ける', () => {
  assert.equal(messageAllowed('linkex.call', dashboard, self), true);
  assert.equal(messageAllowed('settings.set', popup, self), true);
});

test('共有ページ（コンテンツスクリプト）からは、パネルが使う種類だけ受ける', () => {
  for (const type of CONTENT_SCRIPT_TYPES) assert.equal(messageAllowed(type, sharePage, self), true, type);
  for (const type of ['linkex.call', 'settings.set', 'accounts.import', 'jd.add', 'cdn.probe', 'hashes.clear']) {
    assert.equal(messageAllowed(type, sharePage, self), false, type);
  }
});

test('ほかの拡張機能や、種類の分からないものは受けない', () => {
  assert.equal(messageAllowed('queue.start', { ...dashboard, id: 'other' }, self), false);
  assert.equal(messageAllowed(undefined, dashboard, self), false);
  assert.equal(messageAllowed(42, dashboard, self), false);
  // 送り元の URL が分からなければ、コンテンツスクリプトと同じに扱う
  assert.equal(messageAllowed('linkex.call', { id: 'ext' }, self), false);
  assert.equal(messageAllowed('queue.add', { id: 'ext' }, self), true);
});

test('URL の確認は、Linkex の CDN（https の fastspeedcdn.com）だけ', () => {
  assert.equal(isCdnUrl('https://file.fastspeedcdn.com/pool/pub/1/2?auth_key=x'), true);
  assert.equal(isCdnUrl('https://fastspeedcdn.com/a'), true);
  assert.equal(isCdnUrl('http://file.fastspeedcdn.com/a'), false);
  assert.equal(isCdnUrl('http://127.0.0.1:3128/linkgrabberv2/addLinks'), false);
  assert.equal(isCdnUrl('https://fastspeedcdn.com.evil.example/a'), false);
  assert.equal(isCdnUrl('not a url'), false);
});

test('裏のページが受けるのは、拡張機能の Service Worker などタブの外の拡張機能の文脈からだけ', () => {
  assert.equal(fromExtensionContext({ id: 'ext', url: 'chrome-extension://ext/background.js' }, self), true);
  assert.equal(fromExtensionContext({ id: 'ext' }, self), true);
  // コンテンツスクリプト（タブの中・埋め込みの中）からは受けない
  assert.equal(fromExtensionContext(sharePage, self), false);
  assert.equal(fromExtensionContext({ id: 'ext', url: 'https://www.linkex.io/drive/all' }, self), false);
  assert.equal(fromExtensionContext({ id: 'other', url: 'chrome-extension://other/background.js' }, self), false);
});

test('共有ページからは、見張りに足すことだけ受ける（外す・扱いを変える・新着を足すは受けない）', () => {
  assert.equal(messageAllowed('watch.add', sharePage, self), true);
  for (const type of ['watch.remove', 'watch.setMode', 'watch.check', 'watch.addPending', 'watch.dismiss']) {
    assert.equal(messageAllowed(type, sharePage, self), false, type);
  }
});
