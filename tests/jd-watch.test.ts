import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideDownload, missingVerdict, STUCK_MS, stuckStep, type DecideInput } from '../src/shared/jd-watch.ts';
import type { QueueItem } from '../src/shared/queue.ts';

const MB = 1024 * 1024;

function item(patch: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 's:1',
    shareToken: 's',
    shareName: '共有',
    sourceFileId: '1',
    name: 'a.mp4',
    size: 100 * MB,
    relDir: '共有',
    outName: 'a.mp4',
    hash: 'h1',
    state: 'downloading',
    attempts: 0,
    jdId: '10',
    fileSize: 100 * MB,
    addedAt: 0,
    updatedAt: 0,
    ...patch,
  };
}

function input(patch: Partial<DecideInput> = {}): DecideInput {
  return {
    item: item(),
    link: undefined,
    stuck: 'ok',
    missingFor: 60_000,
    confirmMs: 2_000,
    lastSeen: undefined,
    now: 100_000,
    progressDue: true,
    maxAttempts: 3,
    ...patch,
  };
}

// ---------- 一覧から消えた件 ----------

test('最後に見た量で足りていれば、消えた件は完了にして記録する', () => {
  assert.equal(missingVerdict(100, { bytes: 100, speed: 0, at: 0, running: false }, 10_000), 'complete');
});

test('最後に見た速さなら消えるまでに受け取れた量なら、完了とみなす', () => {
  // 98MB 受け取り済み・10MB/秒で、3秒後に消えた
  const seen = { bytes: 98 * MB, speed: 10 * MB, at: 0, running: true };
  assert.equal(missingVerdict(100 * MB, seen, 3_000), 'complete');
});

test('半分しか受け取っていないのに消えたら、受け取り終えていない', () => {
  const seen = { bytes: 50 * MB, speed: 1 * MB, at: 0, running: true };
  assert.equal(missingVerdict(100 * MB, seen, 3_000), 'incomplete');
});

test('止まっていた（無効・待ち）まま消えたら、受け取り終えていない', () => {
  const seen = { bytes: 99 * MB, speed: 0, at: 0, running: false };
  assert.equal(missingVerdict(100 * MB, seen, 3_000), 'incomplete');
});

test('大きさか最後に見た様子が分からなければ、確かめられない', () => {
  assert.equal(missingVerdict(null, { bytes: 1, speed: 0, at: 0, running: false }, 0), 'unknown');
  assert.equal(missingVerdict(100, undefined, 0), 'unknown');
});

test('消えてから確かめる時間がたつまでは、何もしない', () => {
  assert.deepEqual(decideDownload(input({ missingFor: 1_000, confirmMs: 2_000 })), {});
});

test('受け取り終えて消えた件は完了にし、ダウンロード済みとして記録する', () => {
  const d = decideDownload(input({ lastSeen: { bytes: 100 * MB, speed: 0, at: 0, running: false } }));
  assert.equal(d.patch?.state, 'done');
  assert.equal(d.remember, true);
});

test('受け取り終える前に消えた件は失敗にし、ダウンロード済みとは記録しない（再試行で取り直せる）', () => {
  const d = decideDownload(input({ lastSeen: { bytes: 10 * MB, speed: 0, at: 0, running: false } }));
  assert.equal(d.patch?.state, 'error');
  assert.equal(d.patch?.jdId, undefined);
  assert.match(d.patch?.error ?? '', /受け取り終える前に消えました/);
  assert.notEqual(d.remember, true);
  assert.equal(d.log?.[0], 'warn');
});

test('確かめられない消えた件は完了にするが、ダウンロード済みとは記録しない', () => {
  const d = decideDownload(input({ lastSeen: undefined }));
  assert.equal(d.patch?.state, 'done');
  assert.notEqual(d.remember, true);
  assert.match(d.patch?.note ?? '', /確かめられませんでした/);
});

// ---------- 一覧にある件 ----------

test('JD2で完了し、量が足りていれば完了にして記録する', () => {
  const link = { finished: true, statusIconKey: 'true', bytesLoaded: 100 * MB, bytesTotal: 100 * MB };
  const d = decideDownload(input({ link }));
  assert.equal(d.patch?.state, 'done');
  assert.equal(d.remember, true);
});

test('途中で切れて完了にされたら、一覧から外して再試行にする', () => {
  const link = { finished: true, statusIconKey: 'true', bytesLoaded: 10 * MB, bytesTotal: 10 * MB };
  const d = decideDownload(input({ link }));
  assert.equal(d.patch?.state, 'retry');
  assert.equal(d.patch?.attempts, 1);
  assert.equal(d.discard, true);
  assert.match(d.patch?.error ?? '', /途中で切れました/);
});

test('失敗が上限に達したらエラーにする', () => {
  const link = { finished: false, statusIconKey: 'false', status: '接続エラー' };
  const d = decideDownload(input({ link, item: item({ attempts: 2 }) }));
  assert.equal(d.patch?.state, 'error');
  assert.equal(d.log?.[0], 'error');
  assert.match(d.patch?.error ?? '', /接続エラー/);
});

test('無効・スキップにされた件は、メモを付けて待つだけ（同じメモは書き直さない）', () => {
  const link = { enabled: false, bytesLoaded: 5 };
  const first = decideDownload(input({ link }));
  assert.match(first.patch?.note ?? '', /無効・スキップ/);
  assert.equal(first.patch?.state, undefined);
  const again = decideDownload(input({ link, item: item({ note: first.patch?.note }) }));
  assert.equal(again.patch, undefined);
});

test('無効・スキップから戻ったら、メモを消す', () => {
  const link = { enabled: true, running: true, speed: 1, bytesLoaded: 5 };
  const d = decideDownload(
    input({ link, progressDue: false, item: item({ note: 'JD2で無効・スキップにされています（…）', completedLength: 5 }) }),
  );
  assert.equal(Boolean(d.patch && 'note' in d.patch && d.patch.note === undefined), true);
});

test('進み具合だけの変化は、保存してよい頃合いのときだけ書く', () => {
  const link = { running: true, speed: 1, bytesLoaded: 50, bytesTotal: 100 };
  const base = item({ completedLength: 10, totalLength: 100 });
  assert.equal(decideDownload(input({ link, item: base, progressDue: false })).patch, undefined);
  const due = decideDownload(input({ link, item: base, progressDue: true }));
  assert.equal(due.patch?.completedLength, 50);
  assert.equal(due.progressSaved, true);
});

test('進まないので動かし直すときは、そのことをログに出す', () => {
  const link = { running: true, speed: 0, bytesLoaded: 5 };
  const d = decideDownload(input({ link, stuck: 'nudge' }));
  assert.equal(d.nudge, true);
  assert.match(d.log?.[1] ?? '', /動かし直します/);
});

test('動かし直してもまだ進まなければ、失敗としてやり直す', () => {
  const link = { running: true, speed: 0, bytesLoaded: 5 };
  const d = decideDownload(input({ link, stuck: 'give-up' }));
  assert.equal(d.patch?.state, 'retry');
  assert.equal(d.discard, true);
});

// ---------- 進まない件の見張り ----------

test('進まない件は、10分で動かし直し、さらに10分で失敗にする', () => {
  const link = { running: true, speed: 0, bytesLoaded: 5 };
  let step = stuckStep(undefined, link, 0);
  assert.equal(step.verdict, 'ok');
  step = stuckStep(step.next, link, STUCK_MS - 1);
  assert.equal(step.verdict, 'ok');
  step = stuckStep(step.next, link, STUCK_MS);
  assert.equal(step.verdict, 'nudge');
  step = stuckStep(step.next, link, STUCK_MS * 2 - 1);
  assert.equal(step.verdict, 'ok');
  step = stuckStep(step.next, link, STUCK_MS * 2);
  assert.equal(step.verdict, 'give-up');
  assert.equal(step.next, undefined);
});

test('少しでも進むか、速さが出ていれば、見張りをやり直す', () => {
  const first = stuckStep(undefined, { running: true, speed: 0, bytesLoaded: 5 }, 0);
  const moved = stuckStep(first.next, { running: true, speed: 0, bytesLoaded: 6 }, STUCK_MS);
  assert.equal(moved.verdict, 'ok');
  assert.equal(moved.next?.since, STUCK_MS);
  const fast = stuckStep(first.next, { running: true, speed: 10, bytesLoaded: 5 }, STUCK_MS);
  assert.deepEqual(fast, { verdict: 'ok', next: undefined });
});

test('動かし直した直後に一度止まって見えても、動かし直し済みを覚えていて、また進まなければ失敗にする', () => {
  const stuck = { running: true, speed: 0, bytesLoaded: 5 };
  let step = stuckStep(undefined, stuck, 0);
  step = stuckStep(step.next, stuck, STUCK_MS);
  assert.equal(step.verdict, 'nudge');
  // 無効→有効にした直後は、JD2 の待ちで動いていないように見える
  step = stuckStep(step.next, { running: false, speed: 0, bytesLoaded: 5 }, STUCK_MS + 1000);
  assert.equal(step.verdict, 'ok');
  assert.equal(step.next?.nudged, true);
  step = stuckStep(step.next, stuck, STUCK_MS + 2000);
  step = stuckStep(step.next, stuck, STUCK_MS * 2 + 1000);
  assert.equal(step.verdict, 'give-up');
});

test('動いていないあいだの時間は、進まない時間に数えない', () => {
  const first = stuckStep(undefined, { running: true, speed: 0, bytesLoaded: 5 }, 0);
  const idle = stuckStep(first.next, { running: false, speed: 0, bytesLoaded: 5 }, STUCK_MS);
  const again = stuckStep(idle.next, { running: true, speed: 0, bytesLoaded: 5 }, STUCK_MS + 1);
  assert.equal(again.verdict, 'ok');
});
