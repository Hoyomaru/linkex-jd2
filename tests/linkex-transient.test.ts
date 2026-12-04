import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FRAME_RELOADED,
  frameReloadOutcome,
  isTrafficRefusal,
  isTransientLinkexFailure,
  linkexRetryDelay,
  mayRetryLinkex,
  parseRetryAfter,
} from '../src/shared/linkex-transient.ts';

test('速度制限とサーバー側の不調は一時的', () => {
  assert.equal(isTransientLinkexFailure({ error: 'x', status: 429 }), true);
  assert.equal(isTransientLinkexFailure({ error: 'x', status: 502 }), true);
});

test('応答が返ってこなかった（通信が切れた・時間切れ）は一時的', () => {
  assert.equal(isTransientLinkexFailure({ error: 'Network Error', status: null, detail: null }), true);
  assert.equal(isTransientLinkexFailure({ error: 'timeout of 30000ms exceeded' }), true);
});

test('Linkexが中身付きで返したエラーや 4xx は一時的ではない', () => {
  assert.equal(isTransientLinkexFailure({ error: 'disk full', status: null, detail: { code: 413300 } }), false);
  assert.equal(isTransientLinkexFailure({ error: 'Network Error', status: 400 }), false);
  assert.equal(isTransientLinkexFailure({ error: 'index_not_found' }), false);
});

test('保存などの POST は、断られたと分かる 429 のときだけ呼び直す', () => {
  assert.equal(mayRetryLinkex('get', { error: 'Network Error' }), true);
  assert.equal(mayRetryLinkex('post', { error: 'Network Error' }), false);
  assert.equal(mayRetryLinkex('post', { error: 'x', status: 503 }), false);
  assert.equal(mayRetryLinkex('post', { error: 'x', status: 429 }), true);
});

test('URLの発行（file/get）が forbidden で断られたら、転送量の上限とみなす', () => {
  assert.equal(isTrafficRefusal('/api/drive/v1/file/get', { error: 'forbidden' }), true);
  assert.equal(isTrafficRefusal('/api/drive/v1/file/get', { error: 'Forbidden', status: 403 }), true);
});

test('ほかの呼び先の forbidden や、file/get のほかのエラーは転送量の上限とみなさない', () => {
  assert.equal(isTrafficRefusal('/api/drive/v1/file/copy', { error: 'forbidden' }), false);
  assert.equal(isTrafficRefusal('/api/drive/v1/file/get', { error: 'not found' }), false);
});

test('埋め込みの作り直しで切れた読み取りは、埋め込みで呼び直す（件の失敗にしない）', () => {
  assert.equal(frameReloadOutcome({ ok: false, error: FRAME_RELOADED }, true, '/api/drive/v1/file/list'), 'resend');
});

test('埋め込みの作り直しで切れた保存は、二重に保存しないよう送り直さず、一時的な失敗として待つ', () => {
  const out = frameReloadOutcome({ ok: false, error: FRAME_RELOADED }, false, '/api/drive/v1/file/copy');
  assert.notEqual(out, 'resend');
  assert.notEqual(out, null);
  if (out && out !== 'resend') assert.equal(isTransientLinkexFailure(out), true);
});

test('作り直しで切れたのでなければ、結果はそのまま', () => {
  assert.equal(frameReloadOutcome({ ok: false, error: 'not_found' }, true, '/x'), null);
  assert.equal(frameReloadOutcome({ ok: true }, false, '/x'), null);
});

test('Retry-After は秒数でも日付でも読み、読めなければ null', () => {
  const now = Date.UTC(2026, 11, 4, 0, 0, 0);
  assert.equal(parseRetryAfter('30', now), 30_000);
  assert.equal(parseRetryAfter(' 0 ', now), 0);
  assert.equal(parseRetryAfter(new Date(now + 45_000).toUTCString(), now), 45_000);
  // 過去の日付は待たない
  assert.equal(parseRetryAfter(new Date(now - 5_000).toUTCString(), now), 0);
  assert.equal(parseRetryAfter('', now), null);
  assert.equal(parseRetryAfter('soon', now), null);
  assert.equal(parseRetryAfter(null, now), null);
  assert.equal(parseRetryAfter(-3, now), null);
});

test('呼び直しの待ち: 429 は枠が空くまで15秒以上（Retry-After が長ければそれに、上限は60秒）', () => {
  const r429 = { error: 'x', status: 429 };
  assert.equal(linkexRetryDelay('get', r429, 0), 15_000);
  assert.equal(linkexRetryDelay('post', r429, 1), 15_000);
  assert.equal(linkexRetryDelay('get', { ...r429, retryAfterMs: 40_000 }, 0), 40_000);
  assert.equal(linkexRetryDelay('get', { ...r429, retryAfterMs: 5_000 }, 0), 15_000);
  assert.equal(linkexRetryDelay('get', { ...r429, retryAfterMs: 10 * 60_000 }, 0), 60_000);
});

test('呼び直しの待ち: ほかの一時的な失敗は1秒・3秒、それより先と呼び直せない失敗は null', () => {
  const r503 = { error: 'x', status: 503 };
  assert.equal(linkexRetryDelay('get', r503, 0), 1_000);
  assert.equal(linkexRetryDelay('get', r503, 1), 3_000);
  assert.equal(linkexRetryDelay('get', r503, 2), null);
  assert.equal(linkexRetryDelay('get', { error: 'x', status: 429 }, 2), null);
  // 保存（POST）は 429 のときだけ
  assert.equal(linkexRetryDelay('post', r503, 0), null);
  assert.equal(linkexRetryDelay('get', { error: 'not found', status: 404 }, 0), null);
});
