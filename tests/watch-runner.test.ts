import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWatchRunner, type WatchDeps, type WatchWalkResult } from '../src/shared/watch-runner.ts';
import { newWatch, type WatchedShare, type WatchMode } from '../src/shared/share-watch.ts';
import type { EngineState } from '../src/shared/queue.ts';
import type { WalkedShare } from '../src/shared/queue-add.ts';
import type { WalkedFile } from '../src/shared/walk.ts';

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const file = (id: string, folders: string[] = [], size = 10): WalkedFile => ({
  id,
  name: `${id}.mp4`,
  size,
  hash: `h${id}`,
  folders,
});

/** chrome も Linkex も使わない見張りの実行役。呼ばれたことを全部覚えておく */
function setup(opts: {
  watches?: WatchedShare[];
  walk?: (token: string, background: boolean) => Promise<WatchWalkResult>;
  engine?: EngineState;
  startFails?: boolean;
}) {
  let stored: unknown = opts.watches ?? [];
  const calls = {
    walks: [] as { token: string; background: boolean }[],
    added: [] as WalkedShare[][],
    notified: [] as { id: string; message: string }[],
    logs: [] as [string, string][],
    starts: 0,
    background: [] as Promise<unknown>[],
  };
  const deps: WatchDeps = {
    load: async () => structuredClone(stored),
    save: async (watches) => {
      stored = structuredClone(watches);
    },
    walk: (token, o) => {
      calls.walks.push({ token, background: o.background });
      return opts.walk ? opts.walk(token, o.background) : Promise.resolve({ ok: false, error: 'no stub' });
    },
    addToQueue: async (shares) => {
      calls.added.push(shares);
      const files = shares.flatMap((s) => s.files);
      return { added: files.length, addedBytes: files.reduce((n, f) => n + (f.size ?? 0), 0), alreadyQueued: 0, sameContent: 0 };
    },
    readEngine: async () => opts.engine,
    start: async () => {
      calls.starts++;
      if (opts.startFails) throw new Error('JD2に接続できません');
    },
    notify: async (id, _title, message) => {
      calls.notified.push({ id, message });
    },
    log: async (level, message) => {
      calls.logs.push([level, message]);
    },
    intervalHours: async () => 3,
    background: (_what, p) => {
      calls.background.push(p);
    },
    now: () => NOW,
  };
  const runner = createWatchRunner(deps);
  const watches = () => stored as WatchedShare[];
  const settle = () => Promise.all(calls.background);
  return { runner, calls, watches, settle };
}

const watching = (mode: WatchMode, known: string[], extra: Partial<WatchedShare> = {}): WatchedShare => ({
  ...newWatch('T', { shareName: '共有', files: known.map((id) => file(id)) }, mode, NOW - 4 * HOUR),
  ...extra,
});
const ok = (files: WalkedFile[], shareName = '共有'): WatchWalkResult => ({ ok: true, shareName, files });
const finished: EngineState = { paused: true, status: 'finished', message: '', updatedAt: 0 };
const pausedByUser: EngineState = { paused: true, status: 'paused', message: '', updatedAt: 0 };

test('見回り: 期限の来た共有を、固定タブを開かない読み方で読み直す', async () => {
  const { runner, calls } = setup({ watches: [watching('add', ['1'])], walk: async () => ok([file('1')]) });
  await runner.checkDueWatches();
  assert.deepEqual(calls.walks, [{ token: 'T', background: true }]);
});

test('見回り: 期限の来ていない共有は読まない', async () => {
  const w = watching('add', ['1'], { checkedAt: NOW - HOUR });
  const { runner, calls } = setup({ watches: [w], walk: async () => ok([file('1')]) });
  await runner.checkDueWatches();
  assert.equal(calls.walks.length, 0);
});

test('追加して開始: 新着だけをキューに足し、知らせ、全部終わっていれば開始する', async () => {
  const { runner, calls, watches } = setup({
    watches: [watching('start', ['1'])],
    walk: async () => ok([file('1'), file('2'), file('3', [], 5)]),
    engine: finished,
  });
  await runner.checkDueWatches();
  assert.deepEqual(
    calls.added.map((shares) => shares.flatMap((s) => s.files.map((f) => f.id))),
    [['2', '3']],
  );
  assert.equal(calls.notified.length, 1);
  assert.equal(calls.notified[0].id, 'watch:T');
  assert.match(calls.notified[0].message, /2件.*キューに追加しました/);
  assert.equal(calls.starts, 1);
  assert.deepEqual(watches()[0].knownIds, ['1', '2', '3']);
  assert.equal(watches()[0].checkedAt, NOW);
  assert.ok(calls.logs.some(([, m]) => m.includes('処理を開始しました')));
});

test('追加して開始: 利用者が一時停止しているときは、足すだけで開始しない', async () => {
  const { runner, calls } = setup({
    watches: [watching('start', ['1'])],
    walk: async () => ok([file('1'), file('2')]),
    engine: pausedByUser,
  });
  await runner.checkDueWatches();
  assert.equal(calls.added.length, 1);
  assert.equal(calls.starts, 0);
});

test('追加して開始: 開始できなくても（JD2 につながらないなど）、読み直しは失敗にせずログに残す', async () => {
  const { runner, calls, watches } = setup({
    watches: [watching('start', ['1'])],
    walk: async () => ok([file('1'), file('2')]),
    engine: finished,
    startFails: true,
  });
  await runner.checkDueWatches();
  assert.equal(calls.starts, 1);
  assert.equal(watches()[0].error, undefined);
  assert.ok(calls.logs.some(([level, m]) => level === 'warn' && m.includes('開始できませんでした')));
});

test('追加だけ: キューに足すが開始しない', async () => {
  const { runner, calls } = setup({
    watches: [watching('add', ['1'])],
    walk: async () => ok([file('1'), file('2')]),
    engine: finished,
  });
  await runner.checkDueWatches();
  assert.equal(calls.added.length, 1);
  assert.equal(calls.starts, 0);
  assert.equal(calls.notified.length, 1);
});

test('知らせるだけ: キューに足さず新着として残し、押すと専用ページで追加できると知らせる', async () => {
  const { runner, calls, watches } = setup({
    watches: [watching('notify', ['1'])],
    walk: async () => ok([file('1'), file('2')]),
    engine: finished,
  });
  const [r] = await runner.checkWatchesNow('T');
  assert.deepEqual(r, { token: 'T', fresh: 1, added: 0 });
  assert.equal(calls.added.length, 0);
  assert.equal(calls.starts, 0);
  assert.deepEqual(
    watches()[0].pending.map((f) => f.id),
    ['2'],
  );
  assert.match(calls.notified[0].message, /押すと専用ページで追加できます/);
});

test('新着がなければ、足しも知らせもしない', async () => {
  const { runner, calls, watches } = setup({ watches: [watching('start', ['1'])], walk: async () => ok([file('1')]) });
  const [r] = await runner.checkWatchesNow();
  assert.deepEqual(r, { token: 'T', fresh: 0, added: 0 });
  assert.equal(calls.added.length + calls.notified.length + calls.starts, 0);
  assert.equal(watches()[0].checkedAt, NOW);
});

test('新着の保存先: 登録したときのフォルダの下は共有名の段を飛ばす', async () => {
  const { runner, calls } = setup({
    watches: [{ ...watching('add', []), topFolder: 'A', knownIds: ['1'] }],
    walk: async () => ok([file('1', ['A']), file('2', ['A']), file('3', ['B'])]),
  });
  await runner.checkDueWatches();
  assert.deepEqual(
    calls.added[0].map((s) => [Boolean(s.collapseRoot), s.files.map((f) => f.id)]),
    [
      [true, ['2']],
      [false, ['3']],
    ],
  );
});

test('「いま読み直す」は、利用者が頼んだので固定タブを開いてよい読み方で読む', async () => {
  const { runner, calls } = setup({ watches: [watching('add', ['1'])], walk: async () => ok([file('1')]) });
  await runner.checkWatchesNow('T');
  assert.deepEqual(calls.walks, [{ token: 'T', background: false }]);
});

test('読めなければ理由を記録し、ログに分かる文で残す（基準と最後に読めた時刻は変えない）', async () => {
  const w = watching('add', ['1']);
  const { runner, calls, watches } = setup({
    watches: [w],
    walk: async () => ({ ok: false, error: 'frame_unavailable' }),
  });
  const [r] = await runner.checkWatchesNow('T');
  assert.equal(r.error, 'frame_unavailable');
  assert.equal(watches()[0].error, 'frame_unavailable');
  assert.equal(watches()[0].attemptAt, NOW);
  assert.equal(watches()[0].checkedAt, w.checkedAt);
  assert.deepEqual(watches()[0].knownIds, ['1']);
  const [level, message] = calls.logs[0];
  assert.equal(level, 'warn');
  assert.match(message, /読み直せませんでした: 裏の埋め込みページが今は使えず/);
});

test('読み取りが例外で終わっても、読めなかったとして記録する', async () => {
  const { runner, watches } = setup({
    watches: [watching('add', ['1'])],
    walk: async () => {
      throw new Error('boom');
    },
  });
  const [r] = await runner.checkWatchesNow('T');
  assert.equal(r.error, 'boom');
  assert.equal(watches()[0].error, 'boom');
});

test('見回り: 埋め込みもタブも使えなければ、残りの共有は読まずに後で読み直す', async () => {
  const a = { ...watching('add', []), token: 'A', checkedAt: NOW - 9 * HOUR };
  const b = { ...watching('add', []), token: 'B', checkedAt: NOW - 8 * HOUR };
  const c = { ...watching('add', []), token: 'C', checkedAt: NOW - 7 * HOUR };
  const { runner, calls, watches } = setup({
    watches: [a, b, c],
    walk: async () => ({ ok: false, error: 'frame_unavailable' }),
  });
  await runner.checkDueWatches();
  assert.deepEqual(
    calls.walks.map((w) => w.token),
    ['A'],
  );
  assert.deepEqual(
    watches().map((w) => [w.token, w.error, w.attemptAt]),
    [
      ['A', 'frame_unavailable', NOW],
      ['B', 'frame_unavailable', NOW],
      ['C', 'frame_unavailable', NOW],
    ],
  );
});

test('見回り: ほかの理由で読めなければ、次の共有は読む', async () => {
  const a = { ...watching('add', []), token: 'A', checkedAt: NOW - 9 * HOUR };
  const b = { ...watching('add', []), token: 'B', checkedAt: NOW - 8 * HOUR };
  const { runner, calls } = setup({
    watches: [a, b],
    walk: async (token) => (token === 'A' ? { ok: false, error: 'share_not_found' } : ok([])),
  });
  await runner.checkDueWatches();
  assert.deepEqual(
    calls.walks.map((w) => w.token),
    ['A', 'B'],
  );
});

test('読んでいる間に外された共有は、結果を書かない', async () => {
  let removed!: Promise<boolean>;
  const ctx = setup({
    watches: [watching('add', ['1'])],
    walk: async () => {
      removed = ctx.runner.removeWatch('T');
      await removed;
      return ok([file('1'), file('2')]);
    },
  });
  const [r] = await ctx.runner.checkWatchesNow('T');
  assert.equal(await removed, true);
  assert.deepEqual(r, { token: 'T', fresh: 0, added: 0 });
  assert.deepEqual(ctx.watches(), []);
  assert.equal(ctx.calls.added.length, 0);
});

test('読んでいる間に扱いを変えたら、今の扱いで新着を扱う', async () => {
  const ctx = setup({
    watches: [watching('start', ['1'])],
    walk: async () => {
      await ctx.runner.setWatchMode('T', 'notify');
      return ok([file('1'), file('2')]);
    },
    engine: finished,
  });
  await ctx.runner.checkWatchesNow('T');
  assert.equal(ctx.calls.added.length, 0);
  assert.equal(ctx.calls.starts, 0);
  assert.deepEqual(
    ctx.watches()[0].pending.map((f) => f.id),
    ['2'],
  );
});

test('同じ共有を同時に読み直すと、1回の読み取りを分け合う', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const { runner, calls } = setup({
    watches: [watching('add', ['1'])],
    walk: async () => {
      await gate;
      return ok([file('1')]);
    },
  });
  const both = Promise.all([runner.checkWatchesNow('T'), runner.checkWatchesNow('T'), runner.checkDueWatches()]);
  await new Promise((r) => setTimeout(r, 10));
  release();
  await both;
  assert.equal(calls.walks.length, 1);
});

test('登録: 今の中身を基準にし、URL でないもの・登録済み・読めない共有は分けて返す', async () => {
  const { runner, calls, watches } = setup({
    watches: [{ ...watching('add', ['1']), token: 'OLDONE' }],
    walk: async (token) =>
      token === 'NEWONE' ? ok([file('a'), file('b')], '新しい共有') : { ok: false, error: 'frame_unavailable' },
  });
  const r = await runner.addWatches('https://www.linkex.io/f/NEWONE\nOLDONE\nBADONE\n？？', 'notify');
  assert.deepEqual(r.added, [{ token: 'NEWONE', shareName: '新しい共有', files: 2 }]);
  assert.deepEqual(r.already, ['OLDONE']);
  assert.deepEqual(r.invalid, ['？？']);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].token, 'BADONE');
  assert.match(r.failed[0].error, /裏の埋め込みページ/);
  // 登録は利用者が頼んだときなので、固定タブを開いてよい読み方
  assert.ok(calls.walks.every((w) => !w.background));
  const added = watches().find((w) => w.token === 'NEWONE')!;
  assert.deepEqual(added.knownIds, ['a', 'b']);
  assert.equal(added.mode, 'notify');
  assert.deepEqual(added.pending, []);
  assert.equal(calls.added.length, 0);
});

test('新着をキューに足す: 足した分だけ新着から外し、全部終わっていれば裏で開始する', async () => {
  const w = watching('notify', [], { pending: [file('1'), file('2')] });
  const { runner, calls, watches, settle } = setup({ watches: [w], engine: finished });
  const counts = await runner.addPending('T');
  assert.equal(counts.added, 2);
  assert.deepEqual(watches()[0].pending, []);
  await settle();
  assert.equal(calls.starts, 1);
});

test('新着を見送ると、キューに足さずに新着を空にする', async () => {
  const w = watching('notify', [], { pending: [file('1')] });
  const { runner, calls, watches } = setup({ watches: [w] });
  await runner.dismissPending('T');
  assert.deepEqual(watches()[0].pending, []);
  assert.equal(calls.added.length, 0);
});

test('見張りに無い共有の新着を足そうとしたら、読み込み直すよう知らせる', async () => {
  const { runner } = setup({ watches: [] });
  await assert.rejects(runner.addPending('X'), /読み込み直して/);
});

test('見回り: Linkex のページがエラー画面（ネットが切れたなど）でも、残りの共有は読まずに後で読み直す', async () => {
  const a = { ...watching('add', []), token: 'A', checkedAt: NOW - 9 * HOUR };
  const b = { ...watching('add', []), token: 'B', checkedAt: NOW - 8 * HOUR };
  const error = 'Frame with ID 0 is showing error page';
  const { runner, calls, watches } = setup({ watches: [a, b], walk: async () => ({ ok: false, error }) });
  await runner.checkDueWatches();
  assert.deepEqual(
    calls.walks.map((w) => w.token),
    ['A'],
  );
  assert.deepEqual(
    watches().map((w) => w.error),
    [error, error],
  );
});
