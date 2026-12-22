/**
 * 結合テストの土台。本物の Service Worker のコード（src/background/index.ts から先の全部）を、
 * 偽の chrome・Linkex・JD2 と作り物の時計で動かす。
 *
 * - background は拡張子なしの import などを使っていて Node がそのままは読めないので、vite で1ファイルにまとめてから読む
 *   （本番のビルドと同じまとめ方）。読むたびに URL を変えるので、再起動のたびに中の変数はまっさらになる
 * - テストは storage・偽の Linkex・偽の JD2 の様子だけを見る（中の関数は呼ばない）。ファイルの分け方を変えても直さずに済む
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { after, mock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import { ENGINE_KEY, EVENTS_KEY, HASHES_KEY, QUEUE_KEY } from '../../src/shared/queue.ts';
import type { EngineState, EventEntry, QueueItem } from '../../src/shared/queue.ts';
import { SETTINGS_KEY } from '../../src/shared/settings.ts';
import type { Settings } from '../../src/shared/settings.ts';
import { createFakeChrome } from './fake-chrome.ts';
import { createFakeJd2, parseJdUrl } from './fake-jd2.ts';
import type { FakeJd2 } from './fake-jd2.ts';
import { createFakeLinkex } from './fake-linkex.ts';
import type { FakeLinkex } from './fake-linkex.ts';

const ROOT = new URL('../../', import.meta.url);
const outDir = mkdtempSync(fileURLToPath(new URL('node_modules/.linkex-jd2-test-', ROOT)));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
  root: fileURLToPath(ROOT),
  configFile: false,
  logLevel: 'error',
  publicDir: false,
  build: {
    outDir,
    target: 'es2022',
    minify: false,
    modulePreload: false,
    rollupOptions: { input: 'src/background/index.ts', output: { entryFileNames: 'background.mjs' } },
  },
});
const bundleUrl = pathToFileURL(`${outDir}/background.mjs`).href;
let loads = 0;

/** ダウンロード URL の宛先。中身の種類を調べる読み取り（先頭の数バイト）に MP4 の頭を返す */
export const CDN_HOST = 'cdn.fastspeedcdn.com';
const MP4_HEAD = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode('ftypisom'), 0, 0, 2, 0]);

/** 作り物の時計の始まり */
const START_AT = Date.UTC(2026, 0, 15);
/** 時計を進める刻み。この間に起きることの順番は、本物と違うことがある */
const STEP_MS = 50;

/** 待っている非同期の処理（偽の chrome は setImmediate で返す）を進める */
async function flush(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
}

function startClock(now: number): void {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now });
}

export interface World {
  linkex: FakeLinkex;
  jd: FakeJd2;
  /** storage.local の書き込み回数（キーごと） */
  writes: (key: string) => number;
  notifications: { id: string; title: string; message: string }[];
  /**
   * JD2 の API（パス）か CDN（CDN_HOST）の応答を止める。返した関数を呼ぶと続きを返す
   * （頼みは届いていて、返事を待っている形になる）
   */
  hold: (target: string) => () => void;
  queue: () => QueueItem[];
  item: (fileId: string) => QueueItem;
  engine: () => EngineState;
  /** 処理ログ（古い順） */
  log: () => string[];
  hashes: () => string[];
  /** 拡張機能の画面からの頼みを送る */
  send: (message: Record<string, unknown>) => Promise<any>;
  /** 時計を進める */
  advance: (ms: number) => Promise<void>;
  /** cond が真になるまで時計を進める。limitMs たっても真にならなければ失敗 */
  until: (what: string, cond: () => boolean, limitMs?: number) => Promise<void>;
  /** Service Worker を止める（続きは動かない）。downMs の間だけ止めておき、1分ごとの見回りで起こす */
  restart: (downMs?: number) => Promise<void>;
}

export const TOKEN = 'share1';

/** 共有のファイルを作る（id・名前・大きさ・中身のハッシュ） */
export const file = (id: string, size = 1_000) => ({ id, name: `${id}.mp4`, size, hash: `hash-${id}_${size}` });

/** 待機中の件（共有 share1 のファイル） */
export function pendingItem(f: ReturnType<typeof file>): QueueItem {
  return {
    id: `${TOKEN}:${f.id}`,
    shareToken: TOKEN,
    shareName: '共有',
    sourceFileId: f.id,
    name: f.name,
    size: f.size,
    relDir: '共有',
    outName: f.name,
    hash: f.hash,
    state: 'pending',
    attempts: 0,
    addedAt: START_AT,
    updatedAt: START_AT,
  };
}

/** 偽物を用意して Service Worker を起こし、fn を動かす。終わったら片付ける */
export async function withWorld(
  opts: { files: ReturnType<typeof file>[]; settings?: Partial<Settings> },
  fn: (w: World) => Promise<void>,
): Promise<void> {
  const g = globalThis as any;
  const realFetch = g.fetch;
  const realChrome = g.chrome;
  startClock(START_AT);

  const linkex = createFakeLinkex();
  linkex.addShare(TOKEN, '共有', opts.files);
  const jd = createFakeJd2();
  const holds = new Map<string, Promise<void>>();

  const fake = createFakeChrome({ onFrameRequest: (body) => answerFrame(linkex, body) });
  const local = fake.chrome.storage.local;
  local.data[QUEUE_KEY] = opts.files.map(pendingItem);
  local.data[SETTINGS_KEY] = { apiIntervalMs: 0, ...opts.settings };
  g.chrome = fake.chrome;
  g.fetch = (input: string) =>
    fake.call(async () => {
      if (!jd.online) throw new TypeError('Failed to fetch');
      const url = new URL(input);
      if (url.hostname === CDN_HOST) {
        await holds.get(CDN_HOST);
        return new Response(MP4_HEAD, { status: 206 });
      }
      const { path, params } = parseJdUrl(url);
      const { status, body } = jd.handle(path, params);
      await holds.get(path);
      return new Response(JSON.stringify(body), { status });
    });

  const load = () => import(`${bundleUrl}?load=${++loads}`);

  const w: World = {
    linkex,
    jd,
    writes: (key) => fake.writes.get(`local.${key}`) ?? 0,
    notifications: fake.notifications,
    hold(target) {
      let release: () => void = () => undefined;
      holds.set(
        target,
        new Promise<void>((r) => {
          release = r;
        }),
      );
      return () => {
        holds.delete(target);
        release();
      };
    },
    queue: () => local.data[QUEUE_KEY] as QueueItem[],
    item(fileId) {
      const found = w.queue().find((i) => i.sourceFileId === fileId);
      assert.ok(found, `キューに ${fileId} がありません`);
      return found as QueueItem;
    },
    engine: () => local.data[ENGINE_KEY] as EngineState,
    log: () => ((local.data[EVENTS_KEY] as EventEntry[] | undefined) ?? []).map((e) => e.message).reverse(),
    hashes: () => Object.keys((local.data[HASHES_KEY] as object | undefined) ?? {}),
    async send(message) {
      const sender = { id: fake.chrome.runtime.id, url: fake.chrome.runtime.getURL('dashboard.html') };
      let answer: any;
      fake.chrome.runtime.onMessage.emit(message, sender, (res: unknown) => {
        answer = res;
      });
      await w.until(`${message.type} の返事`, () => answer !== undefined);
      assert.ok(answer.ok, `${message.type}: ${answer.error}`);
      return answer.data;
    },
    async advance(ms) {
      for (let left = ms; left > 0; left -= STEP_MS) {
        await flush();
        mock.timers.tick(Math.min(STEP_MS, left));
      }
      await flush();
    },
    async until(what, cond, limitMs = 60_000) {
      await flush();
      const deadline = Date.now() + limitMs;
      while (!cond()) {
        if (Date.now() >= deadline) {
          assert.ok(
            false,
            [
              `${limitMs / 1000}秒たっても「${what}」になりません`,
              JSON.stringify({ queue: w.queue(), engine: w.engine() }, null, 1),
              ...w.log(),
            ].join('\n'),
          );
        }
        await w.advance(STEP_MS);
      }
    },
    async restart(downMs = 30_000) {
      fake.kill();
      await flush();
      // 止めた世代のタイマーを捨てる
      const now = Date.now();
      mock.timers.reset();
      startClock(now + downMs);
      fake.revive();
      await load();
      fake.chrome.alarms.onAlarm.emit({ name: 'tick' });
      await flush();
    },
  };

  try {
    await load();
    await flush();
    await fn(w);
  } finally {
    fake.kill();
    await flush();
    mock.timers.reset();
    g.fetch = realFetch;
    g.chrome = realChrome;
  }
}

/** 裏の埋め込みページ（content/drive-frame.ts）の代わりに答える */
function answerFrame(linkex: FakeLinkex, body: any): unknown {
  switch (body.kind) {
    case 'ping':
      return { ok: true, ready: true, path: '/drive/all' };
    case 'call': {
      const { method, path, params, data } = body.req;
      const res = linkex.handle(method, path, method === 'get' ? params : data);
      if (res.status === 200) return { ok: true, data: res.body };
      return {
        ok: false,
        error: res.body.message,
        detail: res.body,
        status: res.status,
        retryAfter: res.headers['retry-after'] ?? null,
        authEntries: [],
      };
    }
    case 'accounts':
      return {
        currentUid: linkex.currentUid,
        accounts: [...linkex.accounts.values()].map((a) => ({
          uid: a.uid,
          name: a.name,
          email: '',
          status: a.uid === linkex.currentUid ? 'online' : 'logged_out',
          stampAt: 0,
          hasSecret: true,
          cachedTraffic: null,
        })),
        removed: [],
      };
    case 'switch': {
      const fromUid = linkex.currentUid;
      linkex.currentUid = body.toUid;
      return { ok: true, fromUid };
    }
    case 'accountTraffic': {
      const a = linkex.accounts.get(body.uid);
      return a ? { ok: true, used: a.usedTraffic, total: a.totalTraffic } : { ok: false, error: 'not_found' };
    }
    default:
      throw new Error(`偽の埋め込みページは ${body.kind} に答えられません`);
  }
}
