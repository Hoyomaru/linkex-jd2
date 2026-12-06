import type { Request, Response, ResponseMap } from '../shared/messages';
import { FINISHED_STATES, type QueueItem } from '../shared/queue';
import { setSharePriority } from '../shared/scheduler';
import { claimedCopies, removePlan, retryPatch } from '../shared/item-transitions';
import { loadSettings, saveSettings } from './settings-store';
import { kick, pause, start } from './engine';
import { refreshDownloads } from './jd-monitor';
import { addWalkedToQueue, enqueueShares } from './enqueue';
import { callLinkex, ensureLinkexTab, walkShareInTab } from './linkex-tab';
import { addDownload, getInfo, queryLinks, totalSpeed } from './jd2';
import {
  clearEvents,
  clearHashes,
  importHashes,
  inBackground,
  logLater,
  mutateQueue,
  readEngine,
  readQueue,
  removeHashes,
} from './store';
import { watchBadge } from './badge';
import { createMenus, setupMenuClicks } from './menus';
import { setupNotificationClick } from './notify';
import { installOriginRule } from './origin-rule';
import { checkTrafficNow, maintainAccounts } from './account-maintenance';
import { importAccounts, loadRecords, readAccounts, updateRecord } from './linkex-accounts';
import { accountWarnings } from '../shared/accounts';
import { singleTopFolder } from '../shared/files';
import { checkJdUrl } from '../shared/jd-url';
import { addPending, addWatches, checkDueWatches, checkWatchesNow, dismissPending, removeWatch, setWatchMode } from './watch';
import { errorText } from '../shared/error-text';
import { isCdnUrl, messageAllowed } from '../shared/message-guard';

const self = { id: chrome.runtime.id, pageOrigin: chrome.runtime.getURL('') };

chrome.runtime.onMessage.addListener((message: Request, sender, sendResponse) => {
  // 共有ページ（Linkex のページの中のコンテンツスクリプト）からは、パネルが使う種類だけ受ける（shared/message-guard.ts）
  if (!messageAllowed(message?.type, sender, self)) {
    sendResponse({ ok: false, error: '受け付けない頼みです' } satisfies Response);
    return false;
  }
  handle(message, sender.tab?.id)
    .then((data) => sendResponse({ ok: true, data } satisfies Response))
    .catch((e: unknown) => sendResponse({ ok: false, error: errorText(e) } satisfies Response));
  return true; // 非同期で応答する
});

// JD2に断られないよう、JD2へのリクエストから Origin を外す（Service Worker が起きるたびに入れ直す）
inBackground('JD2へのリクエストの Origin を外す決まりの登録', installOriginRule());

// Service Worker が止められても、1分ごとに起きて続きを再開する。
// 起きるたびに作り直すと周期の起点が今に戻ってしまうので、なければ作る
inBackground(
  '1分ごとの見回りの登録',
  chrome.alarms.get('tick').then(async (alarm) => {
    if (!alarm) await chrome.alarms.create('tick', { periodInMinutes: 1 });
  }),
);
// 画面からのメッセージなどで起きたときも、見回りを待たずに続きを再開する（動いていれば何もしない）
inBackground('続きの再開', resumeIfRunning());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'tick') return;
  // 今使っていないアカウントの期限の延長と、尽きたアカウントの転送量の確認（1時間ごと）
  inBackground('アカウントの見回り', maintainAccounts());
  // 見張っている共有のうち、間隔が過ぎたものを読み直す
  inBackground('見張っている共有の読み直し', checkDueWatches());
  inBackground(
    '1分ごとの見回り',
    readEngine().then(async (engine) => {
      if (!engine.paused) kick();
      else await refreshDownloads().catch(() => undefined);
    }),
  );
});
chrome.runtime.onStartup.addListener(() => inBackground('続きの再開', resumeIfRunning()));

// ツールバーの残り件数・右クリックメニュー・通知のクリック
watchBadge();
setupMenuClicks();
setupNotificationClick((tab) => openDashboard(tab));
chrome.runtime.onInstalled.addListener(() => {
  // 右クリックメニューは、古い版の記録の移し替えに失敗しても必ず作る
  createMenus();
  // 移し替えに失敗しても、続きの再開はする
  inBackground(
    'インストール・更新のときの続きの再開',
    migrateOldItems()
      .catch((e) => logLater('warn', `古い版の記録を今の形に移せませんでした: ${errorText(e)}`))
      .then(() => resumeIfRunning()),
  );
});

/** 古い版の記録を今の形に移す */
function migrateOldItems(): Promise<void> {
  // Motrix版で渡したダウンロードは、Motrixの中で最後まで続くので、こちらでは完了扱いにする
  return mutateQueue((items) => {
    for (const item of items) {
      const old = item as QueueItem & { gid?: string };
      if (old.gid !== undefined) {
        if (item.state === 'downloading') {
          Object.assign(item, { state: 'done', note: 'Motrix版で渡した分（確認なし）', updatedAt: Date.now() });
        }
        delete old.gid;
      }
    }
  });
}

/** 専用ページを開く。すでに開いていればそのタブを前に出す */
async function openDashboard(tab?: string): Promise<true> {
  const base = chrome.runtime.getURL('dashboard.html');
  const url = tab ? `${base}#${tab}` : undefined;
  // 開いている自分のページは getContexts で探す（タブの URL を読む tabs 権限を持たないため）。
  // タブを切り替えた後は末尾に #log などが付くので、前方一致で探す
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
  const existing = contexts.find((c) => c.tabId >= 0 && c.documentUrl?.startsWith(base));
  if (existing) {
    await chrome.tabs.update(existing.tabId, url ? { active: true, url } : { active: true });
    if (existing.windowId >= 0) await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: url ?? base });
  }
  return true;
}

async function resumeIfRunning() {
  const engine = await readEngine();
  if (!engine.paused) kick();
}

/** メッセージの種類ごとの受け持ち。応答の形は messages.ts の ResponseMap に合わせる（合わなければ型で分かる） */
type Handlers = {
  [K in Request['type']]: (
    req: Extract<Request, { type: K }>,
    /** 頼んできたタブ（共有ページのパネルから頼まれたとき、そのページの中で共有を読むのに使う） */
    pageTabId?: number,
  ) => Promise<ResponseMap[K]>;
};

const handlers: Handlers = {
  'linkex.call': async (req) => {
    const result = await callLinkex(
      { method: req.method, path: req.path, params: req.params, data: req.data },
      { noNewTab: req.noNewTab },
    );
    if (!result.ok) {
      throw new Error(`${result.error}${result.detail ? ` ${JSON.stringify(result.detail)}` : ''}`);
    }
    return result.data;
  },
  'linkex.openTab': async () => {
    const tabId = await ensureLinkexTab();
    await chrome.tabs.update(tabId, { active: true });
    return tabId;
  },
  'jd.info': () => getInfo(),
  'jd.add': (req) => addDownload(req.url, { dir: req.dir, out: req.out }),
  'jd.active': async () => {
    const ids = (await readQueue()).filter((i) => i.state === 'downloading' && i.jdId).map((i) => i.jdId!);
    // 画面の状態確認は、JD2 が落ちていることを早く見せたいので呼び直しを少なくする
    const [links, speed] = await Promise.all([queryLinks(ids, { quick: true }), totalSpeed({ quick: true })]);
    return {
      downloadSpeed: speed || 0,
      active: links
        .filter((l) => !l.finished)
        .map((l) => ({
          jdId: String(l.uuid),
          totalLength: l.bytesTotal ?? 0,
          completedLength: l.bytesLoaded ?? 0,
          downloadSpeed: l.speed ?? 0,
        })),
    };
  },
  'cdn.probe': (req) => probeCdn(req.url),

  'queue.add': (req, pageTabId) => enqueueShares(req.text, pageTabId),
  'share.walk': async (req, pageTabId) => {
    const res = await walkShareInTab(req.token, { pageTabId, path: req.path });
    if (!res.ok) throw new Error(res.error);
    // 共有全体を読んだときは、ファイルが全部1つのフォルダの下にあるかで決める（フォルダから読んだときはページが決める）
    return {
      shareName: res.shareName,
      files: res.files,
      collapseRoot: res.collapseRoot ?? singleTopFolder(res.files) !== null,
      ...(res.truncated ? { truncated: res.truncated } : {}),
    };
  },
  'queue.addFiles': (req) =>
    addWalkedToQueue([{ token: req.token, shareName: req.shareName, files: req.files, collapseRoot: req.collapseRoot }]),
  'dashboard.open': (req) => openDashboard(req.tab),
  'queue.start': () => start(),
  'queue.pause': () => pause(),
  'queue.retry': (req) =>
    mutateQueue((items) => {
      const item = items.find((i) => i.id === req.id);
      if (item) retryItem(items, item);
    }),
  'queue.retryFailed': (req) =>
    mutateQueue((items) => {
      let n = 0;
      for (const item of items) {
        if (item.state === 'error' && (!req.token || item.shareToken === req.token) && retryItem(items, item)) n++;
      }
      return n;
    }),
  'queue.prioritize': (req) => mutateQueue((items) => setSharePriority(items, req.token, req.on)),
  'queue.remove': (req) => mutateQueue((items) => removeItems(items, new Set([req.id]))),
  'queue.removeMany': (req) => mutateQueue((items) => removeItems(items, new Set(req.ids))),
  'queue.clearFinished': () =>
    mutateQueue((items) => {
      const keep = items.filter((i) => !FINISHED_STATES.includes(i.state));
      items.splice(0, items.length, ...keep);
    }),

  'events.clear': () => clearEvents(),
  'hashes.clear': () => clearHashes(),
  'hashes.remove': (req) => removeHashes(req.hashes),
  'hashes.import': (req) => importHashes(req.hashes),
  'settings.get': () => loadSettings(),
  'settings.set': (req) => {
    // 呼べない接続先は保存しない（保存すると、開始してから「つながらない」としか分からない）
    if (req.patch.jdUrl !== undefined) {
      const checked = checkJdUrl(req.patch.jdUrl);
      if (!checked.ok) throw new Error(checked.error);
      return saveSettings({ ...req.patch, jdUrl: checked.url });
    }
    return saveSettings(req.patch);
  },
  'accounts.list': async () => {
    const [snapshot, settings] = await Promise.all([readAccounts({ fresh: true, noNewTab: true }), loadSettings()]);
    const records = await loadRecords();
    return {
      snapshot,
      records,
      disabled: settings.accountsDisabled,
      switchAccounts: settings.switchAccounts,
      // 一覧が読めないときは「消えた」と決めつけない
      warnings: snapshot ? accountWarnings(snapshot, records, Date.now()) : [],
    };
  },
  'accounts.setEnabled': async (req) => {
    const disabled = new Set((await loadSettings()).accountsDisabled);
    if (req.on) disabled.delete(req.uid);
    else disabled.add(req.uid);
    await saveSettings({ accountsDisabled: [...disabled] });
  },
  'accounts.forget': (req) => updateRecord(req.uid, null),
  'accounts.import': (req) => importAccounts(req.accounts),
  'accounts.checkTraffic': (req) => checkTrafficNow(req.uid),

  'watch.add': (req) => addWatches(req.text, req.mode),
  'watch.remove': (req) => removeWatch(req.token),
  'watch.setMode': (req) => setWatchMode(req.token, req.mode),
  'watch.check': (req) => checkWatchesNow(req.token),
  'watch.addPending': (req) => addPending(req.token),
  'watch.dismiss': (req) => dismissPending(req.token),
};

async function handle(req: Request, pageTabId?: number): Promise<unknown> {
  // 種類ごとの型は handlers の定義で確かめてあるので、ここでは1つの形として呼ぶ
  const handler = handlers[req.type] as ((req: Request, pageTabId?: number) => Promise<unknown>) | undefined;
  // 古い画面（拡張機能を更新する前に開いたページ）から、今はない種類が届くことがある
  if (!handler) throw new Error(`知らないメッセージです: ${String(req.type)}（このページを読み込み直してください）`);
  return handler(req, pageTabId);
}

/**
 * 失敗・省略した件を、もう一度最初からやり直す状態に戻す（items をその場で書き換える）。
 * コピーを持ったまま止まっている件は、コピーを消してから保存し直す（決まりは retryPatch）
 */
function retryItem(items: QueueItem[], item: QueueItem): boolean {
  const patch = retryPatch(item, claimedCopies(items, item.id));
  if (!patch) return false;
  Object.assign(item, patch, { updatedAt: Date.now() });
  return true;
}

/**
 * 一覧から外す。保存中・削除中の件は、ストレージにコピーが残らないよう外さない。
 * コピーを持ったまま止まっている件は、コピーを消してから外す（決まりは removePlan）。すぐ外した数を返す
 */
function removeItems(items: QueueItem[], ids: Set<string>): number {
  const plan = removePlan(items, ids);
  const now = Date.now();
  for (const item of items) {
    const patch = plan.patches.get(item.id);
    if (patch) Object.assign(item, patch, { updatedAt: now });
  }
  const gone = new Set(plan.remove);
  const keep = items.filter((i) => !gone.has(i.id));
  items.splice(0, items.length, ...keep);
  return gone.size;
}

/** ダウンロードURLがまだ使えるかを、先頭1バイトだけ取得して確かめる */
async function probeCdn(url: string): Promise<{ status: number; contentRange: string | null }> {
  // Linkex の CDN だけに送る（JD2 のローカル API など、ほかの宛先には送らない）
  if (!isCdnUrl(url)) throw new Error('LinkexのダウンロードURL（fastspeedcdn.com）ではないため、確かめません');
  const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
  await res.body?.cancel().catch(() => undefined);
  return { status: res.status, contentRange: res.headers.get('content-range') };
}
