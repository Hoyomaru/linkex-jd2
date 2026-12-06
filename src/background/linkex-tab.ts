import { createResultCache, createSerial, sleep } from '../shared/async';
import { createSharedWatcher } from '../shared/shared-watch';
import {
  linkexBridgeCall,
  linkexBridgeCancelWalk,
  linkexBridgeWalkShare,
  type BridgeRequest,
  type BridgeResult,
  type WalkResult,
} from './linkex-bridge';
import { loadSettings } from './settings-store';
import { truncatedText, WALK_PROGRESS_KEY, walkKey, type WalkProgress } from '../shared/walk';
import { logLater } from './store';
import { callViaFrame, walkViaFrame } from './linkex-frame';
import { errorText } from '../shared/error-text';

const DRIVE_URL = 'https://www.linkex.io/drive/all';
const DRIVE_PATTERN = 'https://www.linkex.io/drive/*';
const TAB_KEY = 'linkexTabId';
/** この拡張機能が自分で開いた固定タブ（終わったときに閉じてよいのはこれだけ。ユーザーが開いたタブは閉じない） */
const OWNED_TAB_KEY = 'linkexOwnedTabId';

/** Linkex を使う呼び出し（API・共有の読み取り・ページ内の関数）のうち、まだ終わっていない数 */
let inUse = 0;
function track<T>(p: Promise<T>): Promise<T> {
  inUse++;
  return p.finally(() => inUse--);
}
/** Linkex を使う呼び出しが1つも動いていないか（裏のページ・固定タブを閉じてよいかを見る） */
export const linkexIdle = () => inUse === 0;

const isDrive = (url: string | undefined) => !!url?.startsWith('https://www.linkex.io/drive/');
/** 記録に残すページの場所（クエリなどは付けない） */
const pagePath = (url: string | undefined) => {
  try {
    const u = new URL(url ?? '');
    return `${u.host}${u.pathname}`;
  } catch {
    return '不明なページ';
  }
};
const isLinkex = (url: string | undefined) => !!url && /^https:\/\/(www\.)?linkex\.io\//.test(url);

/** Linkexのログインが切れている。件ごとの失敗ではなく、全体を止める理由になる */
export class LinkexLoginError extends Error {
  /** reason: 何が失敗してログイン切れと判断したか（後から調べられるよう、メッセージに添える） */
  constructor(reason?: string) {
    super(`Linkexのログインが切れています。Linkexにログインし直してから「開始」を押してください${reason ? `（${reason}）` : ''}`);
  }
}

/**
 * タブが使えるようになるのを待つ。
 * ページ全体の読み込み完了（tab.status === 'complete'）は、画像や計測用の通信が1つでも返ってこないと
 * いつまでも来ない（広告ブロッカーや、Edgeが裏のタブの読み込みを後回しにしたときなど）。
 * 使うのはページの通信部品だけなので、ページの中身ができて部品のスクリプトがあれば、使えるとみなす
 */
async function waitForComplete(tabId: number, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return;
    if (isDrive(tab.url) && (await pageReady(tabId))) return;
    await sleep(300);
  }
  throw new Error('Linkexのページの読み込みが終わりませんでした');
}

/** ページの中身ができていて、通信部品のスクリプトが読み込まれているか（確かめられなければ false） */
async function pageReady(tabId: number): Promise<boolean> {
  try {
    const [injection] = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () =>
          document.readyState !== 'loading' &&
          performance
            .getEntriesByType('resource')
            .some(
              (e) =>
                /\/drive\/assets\/js\/index-[^/]+\.js(\?.*)?$/.test(e.name) && (e as PerformanceResourceTiming).responseEnd > 0,
            ),
      }),
      2_000,
    );
    return injection?.result === true;
  } catch {
    return false;
  }
}

/**
 * pageReady が通ったページ。Linkexのタブは status が complete にならないままのことが多く、
 * そのたびに確かめると、APIを1回呼ぶごとにページとのやり取りが1往復増えるので、
 * 読み込み直すかページが移るまでは確かめ直さない
 */
let readyPage: { tabId: number; url: string } | null = null;
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (readyPage?.tabId === tabId && (info.status === 'loading' || info.url !== undefined)) readyPage = null;
});

async function readyOnce(tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.id === undefined || !tab.url) return false;
  if (readyPage?.tabId === tab.id && readyPage.url === tab.url) return true;
  if (!(await pageReady(tab.id))) return false;
  readyPage = { tabId: tab.id, url: tab.url };
  return true;
}

/** 時間内に終わらなければ失敗にする（凍結したタブへの命令は、起きるまで返ってこないため） */
class TabTimeoutError extends Error {}
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TabTimeoutError('timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Edgeの「スリープ中のタブ」などで凍結・破棄されたタブは、拡張機能からの命令を受け付けない。
 * そういうタブは読み込み直して起こす。起こしたら true
 */
async function wakeIfAsleep(tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.id === undefined || !(tab.frozen || tab.discarded)) return false;
  await reloadAndWait(tab.id);
  return true;
}

/** 読み込み直している最中のタブ。同時に呼んでいる複数の件が、それぞれ読み込み直さないようにする */
const reloading = new Map<number, Promise<void>>();
/** タブを読み込み直すたびに増える。呼び出しの途中で読み込み直されたかを見分けるのに使う */
let reloadEpoch = 0;

function reloadAndWait(tabId: number): Promise<void> {
  const current = reloading.get(tabId);
  if (current) return current;
  reloadEpoch++;
  const run = (async () => {
    await chrome.tabs.reload(tabId);
    // 読み込みが始まる前に「complete」を拾わないよう、いったん読み込み中になるのを待つ
    for (let i = 0; i < 10; i++) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status !== 'complete') break;
      await sleep(100);
    }
    await waitForComplete(tabId);
  })().finally(() => reloading.delete(tabId));
  reloading.set(tabId, run);
  return run;
}

/** 前回使った固定タブのID */
let cachedTabId: number | null = null;
/** タブを探している・開いている最中なら、その結果を待って使う（同時に呼ばれてタブが増えないように） */
let ensuring: Promise<number> | null = null;

/**
 * Linkex Web版ドライブの固定タブを用意する。
 * すでに開いていればそれを使い、なければ裏で固定タブとして開く。
 * メモリ不足で破棄されないよう autoDiscardable を切る。
 */
export async function ensureLinkexTab(): Promise<number> {
  // ほかの件が読み込み直している最中なら、終わるのを待つ
  if (cachedTabId !== null) await reloading.get(cachedTabId)?.catch(() => undefined);
  // 前回使ったタブがそのまま使えるなら、確認を最小限にして返す
  if (cachedTabId !== null) {
    const tab = await chrome.tabs.get(cachedTabId).catch(() => undefined);
    if (tab?.id !== undefined && isDrive(tab.url) && (tab.status === 'complete' || (await readyOnce(tab)))) {
      if (await wakeIfAsleep(tab)) {
        const woke = await chrome.tabs.get(tab.id);
        if (!isDrive(woke.url)) throw new LinkexLoginError(`タブが ${pagePath(woke.url)} に移りました`);
      }
      return tab.id;
    }
    cachedTabId = null;
  }
  ensuring ??= findOrOpenTab().finally(() => (ensuring = null));
  return ensuring;
}

/**
 * すでに開いていて使えるドライブのタブ（自分の固定タブか、ユーザーが開いたもの）。無ければ null で、新しくは開かない。
 * 画面の表示や見回りのような、処理を動かしていないときの呼び出しで、固定タブを勝手に開かないために使う
 */
async function existingLinkexTab(): Promise<number | null> {
  if (cachedTabId !== null) {
    const tab = await chrome.tabs.get(cachedTabId).catch(() => undefined);
    if (
      tab?.id !== undefined &&
      isDrive(tab.url) &&
      !tab.frozen &&
      !tab.discarded &&
      (tab.status === 'complete' || (await readyOnce(tab)))
    ) {
      return tab.id;
    }
  }
  const found = await chrome.tabs.query({ url: DRIVE_PATTERN });
  for (const tab of found.sort((a, b) => Number(b.pinned) - Number(a.pinned))) {
    if (tab.id === undefined || tab.frozen || tab.discarded) continue;
    if (tab.status === 'complete' || (await readyOnce(tab))) return tab.id;
  }
  return null;
}

async function findOrOpenTab(): Promise<number> {
  const saved = (await chrome.storage.session.get(TAB_KEY))[TAB_KEY] as number | undefined;
  let tab: chrome.tabs.Tab | undefined;

  if (saved !== undefined) {
    tab = await chrome.tabs.get(saved).catch(() => undefined);
    // 自分の固定タブがLinkexの別のページ（ログイン画面など）にいる場合は、
    // 新しいタブを増やさず、ドライブに戻してみる
    if (tab?.id !== undefined && !isDrive(tab.url)) {
      if (isLinkex(tab.url) || isLinkex(tab.pendingUrl)) {
        tab = await chrome.tabs.update(tab.id, { url: DRIVE_URL });
      } else {
        tab = undefined;
      }
    }
  }
  if (!tab) {
    const found = await chrome.tabs.query({ url: DRIVE_PATTERN });
    tab = found.find((t) => t.pinned) ?? found[0];
  }
  if (!tab) {
    tab = await chrome.tabs.create({ url: DRIVE_URL, pinned: true, active: false });
    if (tab.id !== undefined) await chrome.storage.session.set({ [OWNED_TAB_KEY]: tab.id });
  }
  if (tab.id === undefined) throw new Error('Linkexのタブを開けませんでした');

  await chrome.tabs.update(tab.id, { autoDiscardable: false });
  await chrome.storage.session.set({ [TAB_KEY]: tab.id });
  if (!(await wakeIfAsleep(tab))) await waitForComplete(tab.id);
  // ドライブを開いたのにログイン画面などへ移された場合は、ログインが切れている
  const loaded = await chrome.tabs.get(tab.id);
  if (!isDrive(loaded.url)) throw new LinkexLoginError(`タブが ${pagePath(loaded.url)} に移りました`);
  cachedTabId = tab.id;
  return tab.id;
}

/**
 * 読み終えた共有はしばらく覚えておき、「選んで追加」→「追加」などで読み直さない。
 * 失敗（ok:false も、ログイン切れなどの例外も）は覚えない
 */
const WALK_CACHE_MS = 10 * 60_000;
const walkCache = createResultCache<string, WalkResult>(WALK_CACHE_MS, (res) => !res.ok);

/**
 * 共有の中身をページ内で一括して読む。処理用の順番待ちには並ばない。
 * 同じ共有を読んでいる最中に頼まれたら、その結果を待って使う。
 */
export function walkShareInTab(
  token: string,
  opts: {
    fresh?: boolean;
    pageTabId?: number;
    path?: string[];
    /**
     * 見張りの読み直しなど、利用者が見ていないときの読み取り。埋め込みが使えなくても固定タブを新しく開かない
     * （開いているドライブのタブでだけ読む）。覚えた結果は使わず、ほかの読み取りとも分け合わない
     */
    noNewTab?: boolean;
  } = {},
): Promise<WalkResult> {
  const path = opts.path ?? [];
  if (opts.noNewTab) return track(doWalk(token, opts.pageTabId, path, { noNewTab: true }));
  // 共有全体とその中のフォルダは別々に覚える
  const key = walkKey(token, path);
  return track(walkCache.get(key, Boolean(opts.fresh), () => doWalk(token, opts.pageTabId, path)));
}

/** フォルダから読むときの失敗で、ほかの場所で読み直しても変わらないもの */
const FOLDER_ERRORS = new Set(['folder_not_found', 'folder_ambiguous']);

const isSharePage = (url: string | undefined) => !!url && /^https:\/\/(www\.)?(linkex\.io\/f|l2e\.click\/d)\//.test(url);

/**
 * 共有の中身を読む。まず裏の埋め込みページで読む（拡張機能のページは凍結されず、見ているページも重くならない）。
 * 埋め込みが使えなければ、頼んできた共有ページの中で読む（共有の中身はログインなしで読める）。
 * それもだめならドライブの固定タブで読む。
 */
async function doWalk(
  token: string,
  pageTabId: number | undefined,
  path: string[],
  opts: { noNewTab?: boolean } = {},
  concurrency = 6,
): Promise<WalkResult> {
  const startedAt = Date.now();
  const state = { finished: false };
  // 途中経過は共有とフォルダの組ごとに書く（共有全体とその中のフォルダを同時に読んでも混ざらないように）
  const key = walkKey(token, path);
  let where = '裏の埋め込みページ';
  try {
    let result: WalkResult | null = await walkViaFrame(token, concurrency, path, (p) => {
      if (!state.finished) setProgress(key, { ...p, at: Date.now() }).catch(() => undefined);
    });
    // フォルダが見つからない・決められないのは、どこで読んでも同じなので、ほかの場所で読み直さない
    if (result && !result.ok && FOLDER_ERRORS.has(result.error)) return result;
    if (result && !result.ok) logLater('warn', `埋め込みページで共有を読めませんでした: ${result.error}`);
    if (!result?.ok && pageTabId !== undefined) {
      const tab = await chrome.tabs.get(pageTabId).catch(() => undefined);
      if (isSharePage(tab?.url)) {
        where = '共有ページ';
        result = await walkIn(pageTabId, token, concurrency, path, state);
        if (!result.ok && FOLDER_ERRORS.has(result.error)) return result;
        if (!result.ok) logLater('warn', `共有ページで共有を読めませんでした: ${result.error}`);
      }
    }
    // 埋め込みで失敗したら（理由を問わず）固定タブでも試す。noNewTab なら、開いているドライブのタブがあるときだけ
    if (!result?.ok) {
      const tabId = opts.noNewTab ? await existingLinkexTab() : await ensureLinkexTab();
      if (tabId === null) return result ?? { ok: false, error: 'frame_unavailable' };
      where = 'Linkexのタブ';
      await setProgress(key, { phase: 'tab', files: 0, bytes: 0, folders: 0, at: Date.now() });
      result = await walkIn(tabId, token, concurrency, path, state);
      if (!result.ok && result.error === 'index_not_found') {
        await sleep(1500);
        result = await walkIn(tabId, token, concurrency, path, state);
      }
    }
    const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (result.ok) {
      const folders = new Set(result.files.map((f) => f.folders.join('/'))).size;
      logLater(
        'info',
        `${path.length ? `共有の中のフォルダ（${path.length}段目）を` : '共有を'}読み込み: ${result.files.length}件・フォルダ ${folders}・通信 ${result.requests}回・${sec}秒（${where}で）`,
      );
      const warning = truncatedText(result.truncated);
      if (warning) logLater('warn', `「${result.shareName}」は${warning}`);
    }
    return result;
  } finally {
    state.finished = true;
    await setProgress(key, null);
  }
}

/** ページから20秒以上返事がなければ、凍結などで止まっているとみなす */
const WALK_STALL_MS = 20_000;

/** 指定したタブの中で共有をたどる。そのあいだ、途中経過を拾って storage に書く */
async function walkIn(
  tabId: number,
  token: string,
  concurrency: number,
  path: string[],
  state: { finished: boolean },
): Promise<WalkResult> {
  let lastAlive = Date.now();
  let stallTimer: ReturnType<typeof setInterval> | undefined;
  const timer = setInterval(async () => {
    if (await relayProgress(tabId, token, path, state)) lastAlive = Date.now();
  }, 700);
  try {
    const stalled = new Promise<WalkResult>((resolve) => {
      stallTimer = setInterval(() => {
        if (Date.now() - lastAlive > WALK_STALL_MS) resolve({ ok: false, error: 'tab_unresponsive' });
      }, 1000);
    });
    const run = chrome.scripting
      .executeScript({ target: { tabId }, world: 'MAIN', func: linkexBridgeWalkShare, args: [token, concurrency, path] })
      .then(([injection]) => (injection?.result as WalkResult | undefined) ?? { ok: false as const, error: 'no_result' });
    const result = await Promise.race([run, stalled]);
    if (!result.ok && result.error === 'tab_unresponsive') {
      // ページの中で読み続けないよう止めておく（凍結されていれば、起きたときに止まる）
      void chrome.scripting
        .executeScript({ target: { tabId }, world: 'MAIN', func: linkexBridgeCancelWalk, args: [token, path] })
        .catch(() => undefined);
    }
    return result;
  } catch (e) {
    return { ok: false, error: errorText(e) };
  } finally {
    clearInterval(timer);
    clearInterval(stallTimer);
  }
}

/** ページの途中経過を拾う。ページが返事をしたら true */
async function relayProgress(tabId: number, token: string, path: string[], state: { finished: boolean }): Promise<boolean> {
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      // ページの中で動くので外の関数は使えない（キーは shared/walk.ts の walkKey と同じ決まり）
      func: (t: string, folders: string[]) => {
        const p = (window as any).__linkexJd2WalkProgress?.[[t, ...folders].join('\u0000')];
        return p && !p.done ? { files: p.files, bytes: p.bytes, folders: p.folders, waitSec: p.waitSec ?? 0 } : null;
      },
      args: [token, path],
    });
    const p = injection?.result as Omit<WalkProgress, 'at' | 'phase'> | null | undefined;
    // 読み終わった後に古い途中経過を書き戻さない
    if (p && !state.finished) await setProgress(walkKey(token, path), { ...p, at: Date.now() });
    return true;
  } catch {
    // 途中経過は出せなくても構わない
    return false;
  }
}

const progressSerial = createSerial();
/** 途中経過を storage に書く（key は walkKey。null なら消す） */
function setProgress(key: string, value: WalkProgress | null): Promise<void> {
  return progressSerial(async () => {
    const all = ((await chrome.storage.local.get(WALK_PROGRESS_KEY))[WALK_PROGRESS_KEY] ?? {}) as Record<string, WalkProgress>;
    if (value) all[key] = value;
    else delete all[key];
    await chrome.storage.local.set({ [WALK_PROGRESS_KEY]: all });
  });
}

// API呼び出しは同時に「同時に処理する数」本まで流す。始める間隔は設定どおりに空ける
const startSerial = createSerial();
let lastCallAt = 0;
let activeCalls = 0;
const callWaiters: (() => void)[] = [];

/**
 * Linkex API を1回呼ぶ。noNewTab なら、埋め込みが使えないとき、すでに開いているドライブのタブでだけ呼び、
 * 固定タブを新しくは開かない（どちらも使えなければ失敗にする）。画面の表示のための呼び出しで使う
 */
export function callLinkex(req: BridgeRequest, opts: { noNewTab?: boolean } = {}): Promise<BridgeResult> {
  // 始める順番は頼まれた順。空きができるまで、後の呼び出しも並んで待つ
  const begin = async () => {
    const { apiIntervalMs, parallelItems } = await loadSettings();
    while (activeCalls >= Math.max(1, parallelItems)) await new Promise<void>((r) => callWaiters.push(r));
    const wait = lastCallAt + apiIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    activeCalls++;
  };
  return track(
    startSerial(begin).then(async () => {
      try {
        return await run();
      } finally {
        activeCalls--;
        callWaiters.shift()?.();
      }
    }),
  );

  async function run(): Promise<BridgeResult> {
    const startedAt = Date.now();
    // まず裏の埋め込みページで呼ぶ。使えなければ固定タブで呼ぶ
    let result = await callViaFrame(req, mayResend(req));
    if (!result) {
      const tabId = opts.noNewTab ? await existingLinkexTab() : await ensureLinkexTab();
      if (tabId === null) return { ok: false, error: FRAME_UNAVAILABLE };
      result = await execute(tabId, req);
      // ページの部品がまだ読み込まれていない場合は少し待って1回だけやり直す
      if (!result.ok && result.error === 'index_not_found') {
        await sleep(1500);
        result = await execute(tabId, req);
      }
    }
    // 遅い呼び出しは、どこで時間がかかっているかを後から調べられるよう記録する
    const elapsed = Date.now() - startedAt;
    if (elapsed >= SLOW_CALL_MS) {
      logLater(
        'warn',
        `Linkexの応答が遅い: ${req.path}・${(elapsed / 1000).toFixed(1)}秒${result.ok ? '' : `（${result.error}）`}`,
      );
    }
    return result;
  }
}

/** 固定タブを開かない呼び出しで、埋め込みもタブも使えなかったときのエラー */
export const FRAME_UNAVAILABLE =
  '裏の埋め込みページが今は使えず、開いているLinkexのタブもありません（処理を始めれば固定タブで続けます）';

/** API呼び出し1回の待ち時間の上限 */
const CALL_TIMEOUT_MS = 20_000;
/** これより時間がかかった呼び出しは処理ログに残す */
const SLOW_CALL_MS = 3_000;

/**
 * 応答がないときのタブの様子を調べる（原因を見分けるための記録用）。
 * タブが命令に応じるか、頼んだ通信がページから送られて返ってきているかを見る
 */
async function diagnoseStall(tabId: number, req: BridgeRequest, since: number): Promise<string> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const flags = [
    tab?.frozen ? '凍結' : '',
    tab?.discarded ? '破棄' : '',
    tab?.status !== 'complete' ? `読み込み中(${tab?.status})` : '',
    tab?.active ? '表示中' : '裏',
  ]
    .filter(Boolean)
    .join('・');
  try {
    const [injection] = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: (path: string, sinceMs: number) => {
          // 頼んだ時刻より後に、その通信が返ってきた記録があるか
          const origin = performance.timeOrigin;
          const done = performance
            .getEntriesByType('resource')
            .filter((e) => e.name.includes(path) && origin + e.startTime >= sinceMs - 1000)
            .map((e) => Math.round((e as PerformanceResourceTiming).duration));
          return { done, visible: document.visibilityState };
        },
        args: [req.path, since],
      }),
      3_000,
    );
    const r = injection?.result as { done: number[]; visible: string } | undefined;
    const net = r?.done.length ? `通信は返っている(${r.done.join(',')}ms)` : '通信は返っていない';
    return `タブは応答する・${net}・${r?.visible ?? '?'}・${flags}`;
  } catch {
    return `タブも応答しない・${flags}`;
  }
}

/**
 * タブの中でAPIを1回呼ぶ。途中でタブが凍結されたら、すぐ読み込み直してやり直す。
 * 凍結以外の理由で返事がないときは、様子を記録して1回だけ読み込み直す。
 */
async function execute(tabId: number, req: BridgeRequest): Promise<BridgeResult> {
  const once = async () => {
    const frozen = watchFrozen(tabId);
    try {
      const [injection] = await Promise.race([
        withTimeout(
          chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: linkexBridgeCall, args: [req] }),
          CALL_TIMEOUT_MS,
        ),
        frozen.promise,
      ]);
      return (injection?.result as BridgeResult | undefined) ?? { ok: false as const, error: 'no_result' };
    } finally {
      frozen.stop();
    }
  };
  let timeouts = 0;
  for (let attempt = 1; ; attempt++) {
    const since = Date.now();
    const epoch = reloadEpoch;
    try {
      const result = await once();
      // 途中でほかの件がタブを読み込み直すと、空の返事になることがある。読み込みを待ってやり直す
      if (!result.ok && result.error === 'no_result' && reloadEpoch !== epoch && attempt < MAX_FROZEN_RELOADS) {
        await reloading.get(tabId)?.catch(() => undefined);
        continue;
      }
      return result;
    } catch (e) {
      if (!(e instanceof TabTimeoutError) && !(e instanceof TabFrozenError)) {
        // 同時に動いているほかの件がタブを読み込み直すと、こちらの命令は途中で失敗する。読み込みを待ってやり直す
        if (reloadEpoch === epoch || attempt >= MAX_FROZEN_RELOADS) throw e;
        await reloading.get(tabId)?.catch(() => undefined);
        continue;
      }
      if (e instanceof TabTimeoutError) {
        // 凍結とは別の理由で返事がない。様子を記録してから読み込み直す（これは1回まで）
        if (++timeouts > 1) {
          throw new Error('Linkexのタブが応答しません。Linkexのタブを一度開いてから、もう一度「開始」を押してください');
        }
        const why = await diagnoseStall(tabId, req, since);
        logLater('warn', `Linkexのタブが応答しないため、読み込み直します: ${req.path}（${why}）`);
      }
      // Edgeは裏のタブを数秒で凍結することがあり、よく起きるので1回ずつは書かず、回数だけ数える
      if (e instanceof TabFrozenError && !reloading.has(tabId)) frozenReloads++;
      if (attempt >= MAX_FROZEN_RELOADS) {
        throw new Error(
          'Linkexのタブがすぐに凍結されてしまいます。Linkexのタブを一度表示してから、もう一度「開始」を押してください',
        );
      }
      await reloadAndWait(tabId);
      // 保存は、頼みがもう届いていると送り直したぶん二重に保存してしまう。送り直さずに一時的な失敗として返し、
      // できたコピーは次の周回のコピー探しで拾う（できていなければ、時間切れの後に保存し直す）
      if (!mayResend(req)) {
        return {
          ok: false,
          error: `timeout: Linkexのタブが応答しなかったため、二重に保存しないよう送り直していません（${req.path}）`,
        };
      }
    }
  }
}

/**
 * 返事が来ないまま読み込み直したとき、同じ頼みを送り直してよいか。
 * 保存（file/copy）は、頼みが届いていれば送り直すと二重に保存するので送り直さない
 * （api.ts の呼び直しで POST を 429 のときだけにしているのと同じ考え。削除などは送り直しても同じ結果になる）
 */
function mayResend(req: BridgeRequest): boolean {
  return !(req.method === 'post' && /\/file\/copy$/.test(req.path));
}

let frozenReloads = 0;
/** 凍結されたタブを読み込み直した回数を返し、数え直す */
export function takeFrozenReloads(): number {
  const n = frozenReloads;
  frozenReloads = 0;
  return n;
}

/** 1回の呼び出しの中で、凍結されたタブを読み込み直す回数の上限 */
const MAX_FROZEN_RELOADS = 4;
/** 凍結されていないかを見る間隔 */
const FROZEN_POLL_MS = 250;

/** Edgeに凍結・破棄されたタブには、命令しても返事が来ない */
class TabFrozenError extends Error {}

/**
 * 呼び出しの最中にタブが凍結・破棄されたら、すぐ失敗にする。
 * これがないと、返事の待ちの上限（20秒）まで待ってしまう
 */
/**
 * 凍結・破棄の見張り。同時に呼んでいる件がいくつあっても、タブごとに確かめるのは1本にまとめる
 * （確かめる間隔は今までどおり FROZEN_POLL_MS。呼ぶたびに別々に確かめると、3本で1秒に約12回になっていた）
 */
const frozenWatcher = createSharedWatcher<number>(
  async (tabId) => {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    return Boolean(tab?.frozen || tab?.discarded);
  },
  FROZEN_POLL_MS,
  () => new TabFrozenError('frozen'),
);
// タブの状態が変わった知らせを受けたら、次の周期を待たずに確かめる（受け取れない版でも、上の確かめが保険になる）
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const info = changeInfo as { frozen?: boolean; discarded?: boolean };
  if (info.frozen || info.discarded) frozenWatcher.trigger(tabId);
});

function watchFrozen(tabId: number): { promise: Promise<never>; stop: () => void } {
  return frozenWatcher.watch(tabId);
}

/**
 * ドライブの固定タブの中で関数を1つ実行する（埋め込みが使えないときの代わり）。
 * func は linkex-bridge.ts の関数と同じく、外の変数や関数を参照しないもの。使えなければ null
 */
export function runInLinkexTab<A extends unknown[], T>(
  func: (...args: A) => T,
  args: A,
  opts: { noNewTab?: boolean } = {},
): Promise<{ value: T } | null> {
  return track(runInTab(func, args, opts));
}

async function runInTab<A extends unknown[], T>(
  func: (...args: A) => T,
  args: A,
  opts: { noNewTab?: boolean },
): Promise<{ value: T } | null> {
  try {
    const tabId = opts.noNewTab ? await existingLinkexTab() : await ensureLinkexTab();
    if (tabId === null) return null;
    const [injection] = await withTimeout(
      chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args }),
      CALL_TIMEOUT_MS,
    );
    return injection ? { value: injection.result as T } : null;
  } catch {
    return null;
  }
}

/**
 * この拡張機能が自分で開いた固定タブを閉じる（キューがすべて終わったときに呼ぶ）。
 * 呼び出しの最中・利用者がそのタブを見ているとき・ユーザーが開いたタブは閉じない。閉じたら true
 */
export async function closeOwnLinkexTab(): Promise<boolean> {
  if (!linkexIdle()) return false;
  const owned = (await chrome.storage.session.get(OWNED_TAB_KEY))[OWNED_TAB_KEY] as number | undefined;
  if (owned === undefined) return false;
  const tab = await chrome.tabs.get(owned).catch(() => undefined);
  if (tab?.id === undefined || !isLinkex(tab.url ?? tab.pendingUrl)) {
    // もう無い・ほかのサイトに移った（利用者が使い始めた）タブは、自分のものとして扱わない
    await chrome.storage.session.remove(OWNED_TAB_KEY);
    return false;
  }
  if (tab.active || !linkexIdle()) return false;
  await chrome.tabs.remove(tab.id);
  await chrome.storage.session.remove([OWNED_TAB_KEY, TAB_KEY]);
  if (cachedTabId === tab.id) cachedTabId = null;
  return true;
}
