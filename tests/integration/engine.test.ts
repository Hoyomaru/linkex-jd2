import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tooMany } from '../support/fake-linkex.ts';
import { CDN_HOST, file, withWorld } from '../support/world.ts';
import type { World } from '../support/world.ts';

const MINUTE = 60_000;
const states = (w: World) => w.queue().map((i) => i.state);
const allIn = (w: World, state: string) => states(w).every((s) => s === state);
/** 保存してから取る設定 */
const VIA_STORAGE = { directDownload: false };
/** 保存前からある、利用者のファイル（共有のファイルと同じ名前） */
const ownFile = (id: string) => ({ ...file(id), id: `own-${id}` });

// ---------- ふつうの流れ ----------

test('保存せずに取る：URL を出して JD2 に渡し、完了を見届けて全部終わる', async () => {
  await withWorld({ files: [file('a'), file('b')] }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    await w.send({ type: 'queue.start' });
    await w.until('2件ともダウンロード中', () => allIn(w, 'downloading'));
    assert.deepEqual(w.jd.handed.map((h) => h.name).sort(), ['a.mp4', 'b.mp4']);
    assert.equal(w.jd.downloads[0].dir, 'C:\\Downloads\\共有');
    assert.equal(w.linkex.count('copyFromShare'), 0);

    w.jd.finishAll();
    await w.until('全部終わる', () => w.engine().status === 'finished');
    assert.deepEqual(states(w), ['done', 'done']);
    assert.deepEqual(w.hashes().sort(), [file('a').hash, file('b').hash]);
    assert.ok(w.notifications.some((n) => n.id === 'finished'));
  });
});

test('保存してから取る：JD2 に渡したらコピーを完全削除し、保存前からあるファイルは消さない', async () => {
  await withWorld({ files: [file('a')], settings: VIA_STORAGE }, async (w) => {
    const me = w.linkex.addAccount('u1', 'A');
    me.files.push(ownFile('a'));
    await w.send({ type: 'queue.start' });
    await w.until('ダウンロード中', () => allIn(w, 'downloading'));
    assert.equal(w.linkex.count('copyFromShare'), 1);
    assert.deepEqual(
      me.files.map((f) => f.id),
      ['own-a'],
    );
    assert.equal(me.trash.length, 0);
    assert.equal(w.jd.handed.length, 1);
  });
});

// ---------- アカウントの切り替え ----------

test('転送量が尽きたら別のアカウントに切り替え、残りをそのアカウントで取る', async () => {
  await withWorld({ files: [file('a')] }, async (w) => {
    w.linkex.addAccount('u1', 'A', { used: 100, total: 100 });
    w.linkex.addAccount('u2', 'B');
    await w.send({ type: 'queue.start' });
    await w.until('ダウンロード中', () => allIn(w, 'downloading'));
    assert.equal(w.linkex.currentUid, 'u2');
    assert.deepEqual(
      w.linkex.calls.filter((c) => c.name === 'shareFileGet').map((c) => c.uid),
      ['u2'],
    );
    assert.equal(w.item('a').attempts, 0);
    assert.ok(w.log().some((m) => m.includes('A から B に切り替えました')));
  });
});

test('コピーを持ったまま転送量が尽きたら、コピーを消してから切り替え、新しいアカウントで保存し直す', async () => {
  await withWorld({ files: [file('a')], settings: VIA_STORAGE }, async (w) => {
    const a = w.linkex.addAccount('u1', 'A');
    const b = w.linkex.addAccount('u2', 'B');
    // 保存した後、URL を出すところで尽きる
    w.linkex.override = (call) => {
      if (call.name === 'fileGet' && call.uid === 'u1') a.usedTraffic = a.totalTraffic;
      return null;
    };
    await w.send({ type: 'queue.start' });
    await w.until('ダウンロード中', () => allIn(w, 'downloading'));
    assert.equal(w.linkex.currentUid, 'u2');
    assert.deepEqual(
      w.linkex.calls.filter((c) => c.name === 'copyFromShare').map((c) => c.uid),
      ['u1', 'u2'],
    );
    assert.deepEqual([a.files, a.trash, b.files, b.trash], [[], [], [], []]);
    assert.equal(w.item('a').attempts, 0);
    assert.equal(w.jd.handed.length, 1);
  });
});

test('切り替え先がなければ、件を失敗にせずに待ち、転送量が戻ったら続ける', async () => {
  await withWorld({ files: [file('a')] }, async (w) => {
    const a = w.linkex.addAccount('u1', 'A', { used: 100, total: 100 });
    await w.send({ type: 'queue.start' });
    await w.until('上限待ちの表示', () => w.engine().message.startsWith('転送量の上限に達した'));
    await w.advance(2 * MINUTE);
    assert.deepEqual([w.item('a').state, w.item('a').attempts], ['pending', 0]);
    assert.equal(w.jd.handed.length, 0);

    a.usedTraffic = 0;
    await w.until('ダウンロード中', () => allIn(w, 'downloading'), 6 * MINUTE);
  });
});

// ---------- 渡している最中の停止（handing） ----------

test('JD2 に渡した直後に Service Worker が止まっても、拾い直して二重に渡さない', async () => {
  await withWorld({ files: [file('a')] }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    w.hold('linkgrabberv2/moveToDownloadlist');
    await w.send({ type: 'queue.start' });
    await w.until('JD2 の一覧に入る', () => w.jd.downloads.length === 1);
    assert.deepEqual([w.item('a').state, Boolean(w.item('a').handing), w.item('a').jdId], ['pending', true, undefined]);

    await w.restart();
    await w.until('ダウンロード中', () => allIn(w, 'downloading'));
    assert.equal(w.jd.handed.length, 1);
    assert.equal(w.linkex.count('shareFileGet'), 1);
    assert.equal(w.item('a').jdId, String(w.jd.downloads[0].uuid));
    assert.equal(w.item('a').handing, undefined);
  });
});

test('一覧へ移す前に止まったら、リンクグラバーの残りを片付けてから渡し直す', async () => {
  await withWorld({ files: [file('a')] }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    const release = w.hold('linkgrabberv2/renameLink');
    await w.send({ type: 'queue.start' });
    await w.until('リンクグラバーに入る', () => w.jd.grabbed[0]?.name === 'a.mp4');
    const left = w.jd.grabbed[0].uuid;

    await w.restart();
    release();
    await w.until('ダウンロード中', () => allIn(w, 'downloading'));
    assert.equal(w.jd.handed.length, 1);
    assert.equal(w.jd.grabbed.length, 0);
    assert.notEqual(w.jd.downloads[0].uuid, left);
  });
});

test('保存してから取る件が渡した直後に止まっても、拾い直した後でコピーを消す', async () => {
  await withWorld({ files: [file('a')], settings: VIA_STORAGE }, async (w) => {
    const me = w.linkex.addAccount('u1', 'A');
    w.hold('linkgrabberv2/moveToDownloadlist');
    await w.send({ type: 'queue.start' });
    await w.until('JD2 の一覧に入る', () => w.jd.downloads.length === 1);
    assert.equal(me.files.length, 1);

    await w.restart();
    await w.until('ダウンロード中', () => allIn(w, 'downloading'));
    assert.deepEqual([me.files, me.trash], [[], []]);
    assert.equal(w.jd.handed.length, 1);
    assert.equal(w.linkex.count('copyFromShare'), 1);
  });
});

// ---------- 段階の途中で外から戻される（resetAt） ----------

test('保存を待っている間に Web版で切り替えられたら、古い保存の続きはせず、新しいアカウントで取り直す', async () => {
  await withWorld({ files: [file('a')], settings: VIA_STORAGE }, async (w) => {
    const a = w.linkex.addAccount('u1', 'A');
    const b = w.linkex.addAccount('u2', 'B');
    b.files.push(ownFile('a'));
    w.linkex.copyMs = 3 * MINUTE;
    await w.send({ type: 'queue.start' });
    await w.until('保存を頼んだ', () => w.linkex.count('copyFromShare') === 1);
    const firstCopyAt = w.item('a').copyStartedAt;

    w.linkex.currentUid = 'u2';
    await w.until('切り替えの片付けで戻される', () => w.item('a').resetAt !== undefined, 3 * MINUTE);
    w.linkex.copyMs = 1_000;
    await w.until('ダウンロード中', () => allIn(w, 'downloading'), 10 * MINUTE);

    assert.equal(w.item('a').attempts, 0);
    assert.equal(w.jd.handed.length, 1);
    assert.ok(w.jd.handed[0].url.includes('/u2/'));
    assert.notEqual(w.item('a').copyStartedAt, firstCopyAt);
    // 利用者のファイルは、名前が同じでも消さない。前のアカウントのファイルにも触らない
    assert.deepEqual(
      b.files.map((f) => f.id),
      ['own-a'],
    );
    assert.equal(w.linkex.calls.filter((c) => c.name === 'deleteForever' && c.uid === 'u1').length, 0);
    assert.ok(a.files.length <= 1);
  });
});

test('JD2 に渡している間に切り替えの片付けで戻されても、渡した分をそのまま見届けて二重に渡さない', async () => {
  await withWorld({ files: [file('a')], settings: VIA_STORAGE }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    const b = w.linkex.addAccount('u2', 'B');
    const release = w.hold('linkgrabberv2/moveToDownloadlist');
    await w.send({ type: 'queue.start' });
    await w.until('JD2 の一覧に入る', () => w.jd.downloads.length === 1);

    w.linkex.currentUid = 'u2';
    await w.until('切り替えの片付けで戻される', () => w.item('a').resetAt !== undefined, 3 * MINUTE);
    assert.equal(w.item('a').state, 'pending');
    release();
    await w.until('ダウンロード中', () => allIn(w, 'downloading'));
    await w.advance(10_000);

    assert.equal(w.jd.handed.length, 1);
    assert.equal(w.item('a').jdId, String(w.jd.downloads[0].uuid));
    assert.equal(w.linkex.calls.filter((c) => c.uid === 'u2' && c.name === 'copyFromShare').length, 0);
    assert.deepEqual(b.files, []);
    assert.match(w.item('a').note ?? '', /切り替えと重なりました/);
  });
});

test('JD2 に渡す直前（中身の種類を調べている間）に戻されたら、古い URL は渡さず、新しいアカウントで取り直す', async () => {
  await withWorld({ files: [{ ...file('a'), name: 'a' }], settings: VIA_STORAGE }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    w.linkex.addAccount('u2', 'B');
    const release = w.hold(CDN_HOST);
    await w.send({ type: 'queue.start' });
    await w.until('URL が出る', () => w.linkex.count('fileGet') === 1);

    w.linkex.currentUid = 'u2';
    await w.until('切り替えの片付けで戻される', () => w.item('a').resetAt !== undefined, 3 * MINUTE);
    release();
    await w.until('ダウンロード中', () => allIn(w, 'downloading'), 2 * MINUTE);
    assert.equal(w.jd.handed.length, 1);
    assert.ok(w.jd.handed[0].url.includes('/u2/'));
    // 名前に拡張子が無いので、中身から付ける
    assert.equal(w.jd.handed[0].name, 'a.mp4');
  });
});

// ---------- 速度制限（429） ----------

test('429 は Retry-After の秒数だけ待って呼び直し、件の失敗に数えない', async () => {
  await withWorld({ files: [file('a')] }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    w.linkex.override = (call) => (call.name === 'shareFileGet' && w.linkex.count('shareFileGet') === 1 ? tooMany(30) : null);
    await w.send({ type: 'queue.start' });
    await w.until('ダウンロード中', () => allIn(w, 'downloading'), 2 * MINUTE);
    const [first, second] = w.linkex.calls.filter((c) => c.name === 'shareFileGet').map((c) => c.at);
    assert.ok(second - first >= 30_000 && second - first < 32_000, `待った時間: ${second - first}ms`);
    assert.equal(w.linkex.count('shareFileGet'), 2);
    assert.equal(w.item('a').attempts, 0);
  });
});

test('保存（file/copy）が 429 で断られたら、15秒待って頼み直し、コピーは1つだけできる', async () => {
  await withWorld({ files: [file('a')], settings: VIA_STORAGE }, async (w) => {
    const me = w.linkex.addAccount('u1', 'A');
    w.linkex.override = (call) => (call.name === 'copyFromShare' && w.linkex.count('copyFromShare') === 1 ? tooMany() : null);
    await w.send({ type: 'queue.start' });
    await w.until('ダウンロード中', () => allIn(w, 'downloading'), 2 * MINUTE);
    const [first, second] = w.linkex.calls.filter((c) => c.name === 'copyFromShare').map((c) => c.at);
    assert.ok(second - first >= 15_000 && second - first < 17_000, `待った時間: ${second - first}ms`);
    assert.deepEqual([me.files, me.trash], [[], []]);
    assert.equal(w.jd.handed.length, 1);
    assert.equal(w.item('a').attempts, 0);
  });
});

test('429 が10分以上続いたら、件を失敗にせずに全体を止めて知らせる', async () => {
  await withWorld({ files: [file('a')] }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    w.linkex.override = () => tooMany();
    await w.send({ type: 'queue.start' });
    await w.until('止まる', () => w.engine().status === 'stopped', 20 * MINUTE);
    assert.match(w.engine().message, /Linkexが10分以上応答しません/);
    assert.deepEqual([w.item('a').state, w.item('a').attempts], ['pending', 0]);
    assert.ok(w.notifications.some((n) => n.id === 'stopped'));
  });
});

// ---------- Service Worker の再起動 ----------

test('ダウンロード中に再起動しても、渡し直さずに見届けを続ける', async () => {
  await withWorld({ files: [file('a')] }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    await w.send({ type: 'queue.start' });
    await w.until('ダウンロード中', () => allIn(w, 'downloading'));
    await w.restart();
    await w.advance(10_000);
    assert.equal(w.item('a').state, 'downloading');
    w.jd.finishAll();
    await w.until('全部終わる', () => w.engine().status === 'finished');
    assert.equal(w.item('a').state, 'done');
    assert.equal(w.jd.handed.length, 1);
  });
});

test('保存を待っている間に再起動したら、できたコピーを探して続ける（保存し直さない）', async () => {
  await withWorld({ files: [file('a')], settings: VIA_STORAGE }, async (w) => {
    const me = w.linkex.addAccount('u1', 'A');
    me.files.push(ownFile('a'));
    w.linkex.copyMs = 20_000;
    await w.send({ type: 'queue.start' });
    await w.until('保存を頼んだ', () => w.linkex.count('copyFromShare') === 1);
    assert.equal(w.item('a').state, 'copying');

    await w.restart(5_000);
    await w.until('ダウンロード中', () => allIn(w, 'downloading'), 2 * MINUTE);
    assert.equal(w.linkex.count('copyFromShare'), 1);
    assert.deepEqual(
      me.files.map((f) => f.id),
      ['own-a'],
    );
  });
});

test('止まっている間にアカウントが変わっていたら、前のアカウントのコピーは探さず・消さずに取り直す', async () => {
  await withWorld({ files: [file('a')], settings: VIA_STORAGE }, async (w) => {
    const a = w.linkex.addAccount('u1', 'A');
    const b = w.linkex.addAccount('u2', 'B');
    b.files.push(ownFile('a'));
    w.linkex.copyMs = 10_000;
    await w.send({ type: 'queue.start' });
    await w.until('保存を頼んだ', () => w.linkex.count('copyFromShare') === 1);

    w.linkex.currentUid = 'u2';
    await w.restart();
    await w.until('ダウンロード中', () => allIn(w, 'downloading'), 2 * MINUTE);
    assert.deepEqual(
      b.files.map((f) => f.id),
      ['own-a'],
    );
    assert.equal(w.linkex.calls.filter((c) => c.name === 'deleteForever' && c.uid === 'u1').length, 0);
    assert.ok(a.files.length <= 1);
    assert.equal(w.item('a').attempts, 0);
  });
});

test('一時停止中に再起動しても、勝手に始めない', async () => {
  await withWorld({ files: [file('a')] }, async (w) => {
    w.linkex.addAccount('u1', 'A');
    await w.restart();
    await w.advance(5_000);
    assert.equal(w.item('a').state, 'pending');
    assert.equal(w.linkex.calls.length, 0);
    assert.equal(w.jd.handed.length, 0);
  });
});
