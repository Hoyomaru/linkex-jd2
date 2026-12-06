import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeError, isStorageFull } from '../src/shared/error-text.ts';

test('内部の印は、原因と対処がわかる文にする', () => {
  assert.match(describeError('tab_unresponsive'), /Linkexのタブが応答しません/);
  assert.match(describeError('no_response'), /再読み込み/);
});

test('印のあとの詳しい中身は、かっこで残す', () => {
  assert.match(describeError('no_result {"a":1}'), /返事がありませんでした.*（\{"a":1\}）$/);
});

test('知らないエラーはそのまま', () => {
  assert.equal(describeError('JD2に接続できません。…'), 'JD2に接続できません。…');
  assert.equal(describeError('timeout: 送り直していません'), 'timeout: 送り直していません');
});

test('拡張機能を読み込み直した後の古いページからの送信は、ページの読み込み直しを促す', () => {
  assert.match(
    describeError('Could not establish connection. Receiving end does not exist.'),
    /このページを読み込み直してください/,
  );
});

test('保存領域があふれたエラーは、片付け方を添えた文にする', () => {
  const raw = 'Resource::kQuotaBytes quota exceeded';
  assert.equal(isStorageFull(raw), true);
  assert.equal(isStorageFull('QUOTA_BYTES quota exceeded'), true);
  assert.equal(isStorageFull('JD2に接続できません'), false);
  assert.match(describeError(raw), /保存領域がいっぱい.*完了・省略を一覧から外す/);
});

test('投げられたものを文字にする（Error でなくてもよい）', async () => {
  const { errorText } = await import('../src/shared/error-text.ts');
  assert.equal(errorText(new Error('だめでした')), 'だめでした');
  assert.equal(errorText('文字のまま'), '文字のまま');
  assert.equal(errorText(undefined), 'undefined');
  assert.equal(errorText(null), 'null');
  assert.equal(errorText({ message: 42 }), '42');
});

test('Linkex のページがエラー画面（ネットが切れた・Linkex が応えない）のときは、日本語で原因と対処を出す', () => {
  const text = describeError('Frame with ID 0 is showing error page');
  assert.match(text, /^Linkexのページを開けませんでした/);
  assert.match(text, /少し待ってから/);
  // 元のエラーはかっこで残す（調べるときのため）
  assert.match(text, /（Frame with ID 0 is showing error page）$/);
});
