import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkJdUrl } from '../src/shared/jd-url.ts';

test('初期値はそのまま使える', () => {
  assert.deepEqual(checkJdUrl('http://127.0.0.1:3128'), { ok: true, url: 'http://127.0.0.1:3128' });
});

test('前後の空白と末尾の / は落とす', () => {
  assert.deepEqual(checkJdUrl('  http://localhost:3128/ '), { ok: true, url: 'http://localhost:3128' });
});

test('http:// を書き忘れたら補う', () => {
  assert.deepEqual(checkJdUrl('127.0.0.1:3128'), { ok: true, url: 'http://127.0.0.1:3128' });
});

test('ポートを省くと 80 番として使う', () => {
  assert.deepEqual(checkJdUrl('http://127.0.0.1'), { ok: true, url: 'http://127.0.0.1' });
});

test('空は断る', () => {
  const r = checkJdUrl('   ');
  assert.equal(r.ok, false);
});

test('https は断る', () => {
  const r = checkJdUrl('https://127.0.0.1:3128');
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.error, /http で呼びます/);
});

test('ほかのPCは断る', () => {
  const r = checkJdUrl('http://192.168.1.5:3128');
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.error, /このPCの中/);
});

test('パスや ? 以降が付いていたら断る', () => {
  assert.equal(checkJdUrl('http://127.0.0.1:3128/jd/version').ok, false);
  assert.equal(checkJdUrl('http://127.0.0.1:3128?x=1').ok, false);
});

test('URLとして読めなければ断る', () => {
  assert.equal(checkJdUrl('http://127.0.0.1:99999').ok, false);
});
