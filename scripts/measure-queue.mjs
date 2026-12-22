// キューの件数が多いときに、保存と画面への通知にどれだけかかるかを測る。
// 使い方: npm run build の後に node scripts/measure-queue.mjs [件数 ...]（省くと 1000 10000 50000）
//
// ビルドした拡張機能を Playwright の Chromium に入れ、Service Worker の中でキューの1件だけを変えて全体を保存する
// （store.ts の mutateQueue と同じ形）。外へは通信しない。1回ごとに次の時間を測り、中央値と最大を出す。
// - 写し: structuredClone（指示役が周回ごとに1回、書き換えのたびに1回以上行う）
// - 保存: storage.local.set が返るまで
// - 通知: 保存を始めてから、専用ページの onChanged に届くまで
// - 固まり: 1回の保存で、専用ページが 50ms 以上続けて動けなかった時間の合計（受け取った値の読み取りと描き直し）
import path from 'node:path';
import { chromium } from '@playwright/test';
import { appendWalked } from '../src/shared/queue-add.ts';

const ROUNDS = 10;
const SHARE_FILES = 1_000;
const sizes = process.argv.slice(2).map(Number);
if (sizes.length === 0) sizes.push(1_000, 10_000, 50_000);

/** 本物の追加の処理で、count 件のキューを作る（1共有 1000件、3割は完了） */
function makeQueue(count) {
  const hex = (n) => n.toString(16).padStart(32, '0');
  const shares = [];
  for (let from = 0; from < count; from += SHARE_FILES) {
    const token = `share${from / SHARE_FILES}`;
    shares.push({
      token,
      shareName: `サンプルの共有 ${from / SHARE_FILES}`,
      files: Array.from({ length: Math.min(SHARE_FILES, count - from) }, (_, i) => ({
        id: hex(from + i),
        name: `サンプルの動画ファイル ${from + i}.mp4`,
        size: 100_000_000 + i,
        hash: `${hex(from + i)}_${100_000_000 + i}`,
        folders: [`フォルダ ${Math.floor(i / 100)}`],
      })),
    });
  }
  const items = [];
  appendWalked(items, shares, [], Date.now());
  for (const [i, item] of items.entries()) if (i % 10 < 3) item.state = 'done';
  return items;
}

/** Service Worker の中で動く。1件だけ変えて保存するのを rounds 回くり返し、それぞれの時間（ミリ秒）を返す */
async function saveRounds(rounds) {
  const now = () => performance.timeOrigin + performance.now();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let { queue } = await chrome.storage.local.get('queue');
  const results = [];
  for (let i = 0; i < rounds; i++) {
    // 前の回の描き直しが落ち着くのを待つ
    await wait(1_500);
    const t0 = now();
    const next = structuredClone(queue);
    const cloned = now();
    next[i].note = `計測 ${i}`;
    next[i].updatedAt = Date.now();
    const startedAt = now();
    await chrome.storage.local.set({ queue: next });
    results.push({ clone: cloned - t0, save: now() - startedAt, startedAt });
    queue = next;
  }
  await wait(1_500);
  return results;
}

/** 専用ページの中で動く。キューの変化が届いた時刻と、固まった時間を記録し始める */
function watchPage() {
  const now = () => performance.timeOrigin + performance.now();
  window.__arrived = [];
  window.__busy = [];
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.queue) window.__arrived.push(now());
  });
  // 10ms ごとのタイマーが遅れた分を、動けなかった時間とみなす
  let last = now();
  setInterval(() => {
    const t = now();
    if (t - last - 10 >= 50) window.__busy.push({ at: last, ms: t - last - 10 });
    last = t;
  }, 10);
}

const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const sec = (ms) => `${(ms / 1000).toFixed(3)}秒`;
  return `${sec(sorted[Math.floor(sorted.length / 2)])} / ${sec(sorted.at(-1))}`;
};

const EXT_DIR = path.resolve('dist');
console.log('時間は「中央値 / 最大」');
console.log('| 件数 | 大きさ | 写し | 保存（画面なし） | 保存（専用ページあり） | 通知 | 固まり |');
console.log('|---|---|---|---|---|---|---|');
for (const count of sizes) {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--no-first-run',
    ],
  });
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  // 手元で動いている本物の JD2 を呼ばないよう、つながらない接続先にしておく
  await sw.evaluate(() => chrome.storage.local.set({ settings: { jdUrl: 'http://127.0.0.1:9' } }));
  const queue = makeQueue(count);
  const bytes = Buffer.byteLength(JSON.stringify(queue));
  await sw.evaluate((q) => chrome.storage.local.set({ queue: q }), queue);

  const alone = await sw.evaluate(saveRounds, ROUNDS);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${new URL(sw.url()).host}/dashboard.html`);
  await page.locator('#queue-groups .group').first().waitFor({ timeout: 60_000 });
  await page.evaluate(watchPage);
  const open = await sw.evaluate(saveRounds, ROUNDS);
  const { arrived, busy } = await page.evaluate(() => ({ arrived: window.__arrived, busy: window.__busy }));
  if (arrived.length !== ROUNDS) throw new Error(`通知の数が合いません: ${arrived.length}`);

  const busyOf = (i) => {
    const until = open[i + 1]?.startedAt ?? Number.POSITIVE_INFINITY;
    return busy.filter((b) => b.at + b.ms >= open[i].startedAt && b.at < until).reduce((sum, b) => sum + b.ms, 0);
  };
  console.log(
    `| ${[
      count.toLocaleString('en-US'),
      `約${Math.round(bytes / 1024 ** 2)}MB`,
      summary([...alone, ...open].map((r) => r.clone)),
      summary(alone.map((r) => r.save)),
      summary(open.map((r) => r.save)),
      summary(open.map((r, i) => arrived[i] - r.startedAt)),
      summary(open.map((_, i) => busyOf(i))),
    ].join(' | ')} |`,
  );
  await context.close();
}
