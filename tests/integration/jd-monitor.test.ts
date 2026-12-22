import assert from 'node:assert/strict';
import { test } from 'node:test';
import { file, withWorld } from '../support/world.ts';
import type { World } from '../support/world.ts';

const MINUTE = 60_000;
const SIZE = 1_000_000;

/** a を JD2 に渡し、ダウンロード中になったところから始める */
async function downloading(fn: (w: World) => Promise<void>): Promise<void> {
  await withWorld({ files: [file('a', SIZE)] }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    await w.send({ type: 'queue.start' });
    await w.until('ダウンロード中', () => w.item('a').state === 'downloading');
    await fn(w);
  });
}

test('途中で切れたまま完了にされた件は、JD2 から消して新しい URL で取り直す', async () => {
  await downloading(async (w) => {
    const first = w.jd.downloads[0];
    w.jd.finish(first, SIZE / 2);
    await w.until('渡し直す', () => w.jd.handed.length === 2 && w.item('a').state === 'downloading');
    assert.equal(w.item('a').attempts, 1);
    assert.equal(w.jd.downloads.length, 1);
    assert.notEqual(w.jd.handed[0].url, w.jd.handed[1].url);
    assert.deepEqual(w.hashes(), []);

    w.jd.finishAll();
    await w.until('全部終わる', () => w.engine().status === 'finished');
    assert.equal(w.item('a').state, 'done');
  });
});

test('3回続けて切れたらエラーにする', async () => {
  await downloading(async (w) => {
    for (let n = 1; n <= 3; n++) {
      await w.until(`${n}回目を渡す`, () => w.jd.handed.length === n && w.item('a').state === 'downloading');
      w.jd.finish(w.jd.downloads[0], SIZE / 2);
      await w.until(`${n}回目の失敗`, () => w.item('a').attempts === n);
    }
    await w.until('全部終わる', () => w.engine().status === 'finished');
    assert.equal(w.item('a').state, 'error');
    assert.equal(w.jd.handed.length, 3);
  });
});

test('受け取り終える前に JD2 の一覧から消えたら、完了にせずエラーにする', async () => {
  await downloading(async (w) => {
    Object.assign(w.jd.downloads[0], { bytesLoaded: 1_000, speed: 0, running: false });
    await w.advance(5_000);
    w.jd.downloads = [];
    await w.until('エラー', () => w.item('a').state === 'error', 2 * MINUTE);
    assert.deepEqual(w.hashes(), []);
    assert.match(w.item('a').error ?? '', /受け取り終える前に消えました/);
  });
});

test('10分進まなければ止めて動かし直し、さらに10分進まなければ取り直す', async () => {
  await downloading(async (w) => {
    Object.assign(w.jd.downloads[0], { bytesLoaded: 1_000, speed: 0, running: true });
    await w.until('動かし直す', () => w.jd.count('downloadsV2/setEnabled') === 2, 11 * MINUTE);
    assert.equal(w.jd.downloads[0].enabled, true);
    assert.equal(w.item('a').attempts, 0);
    await w.until('渡し直す', () => w.jd.handed.length === 2, 12 * MINUTE);
    assert.equal(w.item('a').attempts, 1);
  });
});

test('JD2 に3分つながらなければ全体を止め、「開始」し直したら渡した分を見届ける', async () => {
  await downloading(async (w) => {
    w.jd.online = false;
    await w.advance(2 * MINUTE);
    assert.equal(w.engine().paused, false);
    await w.until('止まる', () => w.engine().status === 'stopped', 5 * MINUTE);
    assert.deepEqual([w.item('a').state, w.item('a').attempts], ['downloading', 0]);

    w.jd.online = true;
    w.jd.finishAll();
    await w.send({ type: 'queue.start' });
    await w.until('全部終わる', () => w.engine().status === 'finished');
    assert.equal(w.item('a').state, 'done');
    assert.equal(w.jd.handed.length, 1);
  });
});

test('ダウンロード中の進み具合は、30秒に1回までしか保存しない', async () => {
  await downloading(async (w) => {
    await w.advance(5_000);
    const before = w.writes('queue');
    for (let i = 0; i < 60; i++) {
      w.jd.downloads[0].bytesLoaded += 1_000;
      await w.advance(1_000);
    }
    assert.ok(w.writes('queue') - before <= 3, `1分間の保存回数: ${w.writes('queue') - before}`);
    assert.ok((w.item('a').completedLength ?? 0) > 0);
  });
});
