import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSerial, sleep } from '../src/shared/async.ts';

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
