import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAccountCsv, parseCsv } from '../src/shared/account-import.ts';
import { linkexImportAccounts } from '../src/background/linkex-bridge.ts';

const KEY = 'linkex_user_cache_v1';
const now = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/** 中身だけ本物の形をした偽の JWT（署名は適当） */
function jwt(claims: Record<string, unknown>): string {
  const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.sig`;
}
const issued = (now - DAY) / 1000;
const refresh = (uid: string, iat = issued) => jwt({ sub: uid, iat, exp: iat + 20 * 86400 });

const HEAD = 'email,password,uid,token,refresh_token,status,created';

test('parseCsv: 囲みの中の , と "" と改行を値として読む', () => {
  assert.deepEqual(parseCsv('a,"b,c","d""e"\r\n"f\ng",h\n'), [
    ['a', 'b,c', 'd"e'],
    ['f\ng', 'h'],
  ]);
});

test('parseAccountCsv: 列を見出しで探し、期限の起点は refresh_token の発行時刻', () => {
  const csv = `${HEAD}\nx@example.com,"p,w""d",111,TOKEN,${refresh('111')},success,2026-11-29T10:58:22\n`;
  const r = parseAccountCsv(csv, now);
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(r.accounts, [
    { uid: '111', email: 'x@example.com', token: 'TOKEN', refreshToken: refresh('111'), stampAt: now - DAY },
  ]);
});

test('parseAccountCsv: 失敗した行・持ち主違い・期限切れ・重複・空は足さない', () => {
  const csv = [
    HEAD,
    `a@x,p,1,,${refresh('1')},failed,`,
    `b@x,p,2,,${refresh('999')},success,`,
    `c@x,p,3,,${refresh('3', (now - 30 * DAY) / 1000)},success,`,
    `d@x,p,4,,${refresh('4')},success,`,
    `e@x,p,4,,${refresh('4')},success,`,
    `f@x,p,,,,success,`,
  ].join('\n');
  const r = parseAccountCsv(csv, now);
  assert.deepEqual(
    r.accounts.map((a) => a.uid),
    ['4'],
  );
  assert.deepEqual(
    r.skipped.map((s) => s.line),
    [2, 3, 4, 6, 7],
  );
});

test('parseAccountCsv: 必須の列が無ければ何も足さない', () => {
  const r = parseAccountCsv('email,password\na,b\n', now);
  assert.equal(r.accounts.length, 0);
  assert.equal(r.skipped[0].line, 1);
});

test('parseAccountCsv: 読めない refresh_token なら作った時刻を起点にし、先の時刻にはしない', () => {
  const r = parseAccountCsv(`uid,refresh_token,created\n5,opaque,2020-01-01T00:00:00Z\n6,opaque,2099-01-01T00:00:00Z\n`, now);
  assert.equal(r.accounts[0].stampAt, Date.parse('2020-01-01T00:00:00Z'));
  assert.equal(r.accounts[1].stampAt, now);
});

function fakeStorage(value: unknown) {
  const store = new Map<string, string>();
  if (value !== undefined) store.set(KEY, JSON.stringify(value));
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  return () => JSON.parse(store.get(KEY) ?? 'null');
}

const entry = (uid: string) => ({ uid, email: `${uid}@x`, token: 'T', refreshToken: 'R', stampAt: now - DAY });

test('linkexImportAccounts: 新しいアカウントを足し、今のものと期限内のものは触らない', () => {
  const read = fakeStorage({
    currentUid: 'cur',
    other: 'keep',
    users: {
      cur: { credentials: { token: 'A', refreshTokenUpdatedAt: now - DAY }, sessionStatus: 'online' },
      fresh: { credentials: { refreshToken: 'B', refreshTokenUpdatedAt: now - DAY }, profile: { nickname: 'n' } },
    },
  });
  const r = linkexImportAccounts([entry('cur'), entry('fresh'), entry('new')], now);
  assert.equal(r.added, 1);
  assert.equal(r.renewed, 0);
  assert.deepEqual(
    r.skipped.map((s) => s.uid),
    ['cur', 'fresh'],
  );
  const after = read();
  assert.equal(after.other, 'keep');
  assert.equal(after.currentUid, 'cur');
  assert.equal(after.users.cur.credentials.token, 'A');
  assert.equal(after.users.fresh.credentials.refreshToken, 'B');
  assert.deepEqual(after.users.new.credentials, { token: 'T', refreshToken: 'R', refreshTokenUpdatedAt: now - DAY });
  assert.equal(after.users.new.sessionStatus, 'logged_out');
  assert.equal(after.users.new.profile.email, 'new@x');
});

test('linkexImportAccounts: 期限切れと、外されてログイン情報が無いものは入れ直す（名前は残す）', () => {
  const read = fakeStorage({
    users: {
      old: { credentials: { refreshToken: 'X', refreshTokenUpdatedAt: now - 30 * DAY }, profile: { nickname: 'old-name' } },
      removed: { profile: { nickname: 'r' } },
    },
  });
  const r = linkexImportAccounts([entry('old'), entry('removed')], now);
  assert.equal(r.renewed, 2);
  const after = read();
  assert.equal(after.users.old.credentials.refreshToken, 'R');
  assert.equal(after.users.old.profile.nickname, 'old-name');
  assert.equal(after.users.removed.credentials.refreshToken, 'R');
});

test('linkexImportAccounts: 保存場所が空でも足せ、何も足さなければ書かない', () => {
  const read = fakeStorage(undefined);
  assert.equal(linkexImportAccounts([entry('a')], now).added, 1);
  assert.equal(read().users.a.credentials.refreshToken, 'R');
  const read2 = fakeStorage(undefined);
  linkexImportAccounts([], now);
  assert.equal(read2(), null);
});
