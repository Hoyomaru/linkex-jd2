import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOwnExtensionParent } from '../src/shared/frame-parent.ts';

test('ほかの拡張機能のページに埋め込まれたときは、頼みを受け付けない', () => {
  assert.equal(isOwnExtensionParent('chrome-extension://otherextensionid', 'myextensionid'), false);
});

test('この拡張機能のページに埋め込まれたときだけ受け付ける', () => {
  assert.equal(isOwnExtensionParent('chrome-extension://myextensionid', 'myextensionid'), true);
});

test('自分の ID が分からない（印が無い）ときは受け付けない', () => {
  assert.equal(isOwnExtensionParent('chrome-extension://myextensionid', null), false);
  assert.equal(isOwnExtensionParent('chrome-extension://', ''), false);
});

test('普通のタブ（親が無い）やウェブページの親は受け付けない', () => {
  assert.equal(isOwnExtensionParent('', 'myextensionid'), false);
  assert.equal(isOwnExtensionParent('https://example.com', 'myextensionid'), false);
});
