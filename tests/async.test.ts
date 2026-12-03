import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createResultCache, createSerial, sleep } from '../src/shared/async.ts';

test('createSerial は頼まれた順に1本ずつ実行する', async () => {
  const serial = createSerial();
  const log: string[] = [];
  const a = serial(async () => {
    log.push('a:start');
    await sleep(20);
    log.push('a:end');
    return 'a';
  });
  const b = serial(async () => {
    log.push('b:start');
    log.push('b:end');
    return 'b';
  });
  assert.deepEqual(await Promise.all([a, b]), ['a', 'b']);
  assert.deepEqual(log, ['a:start', 'a:end', 'b:start', 'b:end']);
});

test('createSerial は前の処理が失敗しても次を動かし、失敗は呼んだ側に返す', async () => {
  const serial = createSerial();
  const failed = serial(async () => {
    throw new Error('だめ');
  });
  const ok = serial(async () => 1);
  await assert.rejects(failed, /だめ/);
  assert.equal(await ok, 1);
});

test('createSerial は作るごとに別の列になる', async () => {
  const one = createSerial();
  const two = createSerial();
  const log: string[] = [];
  const slow = one(async () => {
    await sleep(20);
    log.push('one');
  });
  const fast = two(async () => {
    log.push('two');
  });
  await Promise.all([slow, fast]);
  assert.deepEqual(log, ['two', 'one']);
});

test('createResultCache は、例外で終わった呼び出しを覚えない（ログインし直した後に同じ失敗を返さない）', async () => {
  const cache = createResultCache<string, string>(60_000, () => false);
  let calls = 0;
  const first = cache.get('k', false, async () => {
    calls++;
    throw new Error('ログインが切れています');
  });
  await assert.rejects(first);
  const second = await cache.get('k', false, async () => {
    calls++;
    return 'ok';
  });
  assert.equal(second, 'ok');
  assert.equal(calls, 2);
});

test('createResultCache は、失敗の結果を覚えず、成功は時間内なら使い回す', async () => {
  let now = 0;
  const cache = createResultCache<string, { ok: boolean }>(
    1000,
    (v) => !v.ok,
    () => now,
  );
  let calls = 0;
  const run = (ok: boolean) => async () => {
    calls++;
    return { ok };
  };
  await cache.get('k', false, run(false));
  await cache.get('k', false, run(true));
  assert.equal(calls, 2);
  await cache.get('k', false, run(true));
  assert.equal(calls, 2);
  await cache.get('k', true, run(true));
  assert.equal(calls, 3);
  now = 2000;
  await cache.get('k', false, run(true));
  assert.equal(calls, 4);
});

test('createResultCache は、同時の呼び出しを1つにまとめる', async () => {
  const cache = createResultCache<string, number>(1000, () => false);
  let calls = 0;
  const make = async () => {
    calls++;
    await sleep(10);
    return 1;
  };
  await Promise.all([cache.get('k', false, make), cache.get('k', false, make)]);
  assert.equal(calls, 1);
});

test('待たずに走らせた処理の失敗は、受け手に渡し、受け手が失敗しても外に漏らさない', async () => {
  const { settle } = await import('../src/shared/async.ts');
  const seen: unknown[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  (globalThis as any).process.on('unhandledRejection', onUnhandled);
  try {
    settle(Promise.reject(new Error('だめ')), (e) => seen.push(e));
    settle(Promise.reject(new Error('受け手も失敗')), () => {
      throw new Error('受け手の失敗');
    });
    settle(Promise.reject(new Error('非同期の受け手も失敗')), async () => {
      throw new Error('受け手の失敗');
    });
    settle(Promise.resolve(1), (e) => seen.push(e));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seen.length, 1);
    assert.match(String((seen[0] as Error).message), /だめ/);
    assert.equal(unhandled.length, 0);
  } finally {
    (globalThis as any).process.off('unhandledRejection', onUnhandled);
  }
});
