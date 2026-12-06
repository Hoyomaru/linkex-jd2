/**
 * 共有の見張り。登録した共有を設定の間隔ごとに読み直し、新しく足されたファイルだけを扱う
 * （決まりは shared/share-watch.ts）。1分ごとの見回り（index.ts の tick）から checkDueWatches を呼ぶ。
 * 見回りの読み直しは、利用者が見ていないときに動くので固定タブを新しく開かない
 */
import { formatBytes } from '../shared/files';
import { describeError, errorText } from '../shared/error-text';
import type { AddFilesResult, WatchAddResult, WatchCheckResult } from '../shared/messages';
import {
  applyFailure,
  applySuccess,
  DEFAULT_WATCH_MODE,
  dueWatches,
  newWatch,
  normalizeWatches,
  sharesToAdd,
  shouldAutoStart,
  WATCHES_KEY,
  type WatchedShare,
  type WatchMode,
} from '../shared/share-watch';
import { parseShareTokens } from '../shared/share-url';
import { truncatedText } from '../shared/walk';
import { createSerial } from '../shared/async';
import { addWalkedToQueue } from './enqueue';
import { start } from './engine';
import { walkShareInTab } from './linkex-tab';
import { notify } from './notify';
import { loadSettings } from './settings-store';
import { inBackground, logEvent, readEngine } from './store';

// 見張りの一覧の書き換えは1本にまとめる（読み直しの結果と、画面からの扱いの変更・解除が重なっても消えないように）
const serial = createSerial();

async function loadWatches(): Promise<WatchedShare[]> {
  return normalizeWatches((await chrome.storage.local.get(WATCHES_KEY))[WATCHES_KEY]);
}

function mutateWatches<T>(fn: (watches: WatchedShare[]) => T): Promise<T> {
  return serial(async () => {
    const watches = await loadWatches();
    const result = fn(watches);
    await chrome.storage.local.set({ [WATCHES_KEY]: watches });
    return result;
  });
}

/** 読み直している最中の共有（同じ共有を同時に2回読まない。「今すぐ確かめる」は読んでいる最中の結果を待つ） */
const inFlight = new Map<string, Promise<WatchCheckResult>>();

/** 共有を見張りに足す。今の中身を読んで基準にする（利用者が頼んだときなので、要れば固定タブも開く） */
export async function addWatches(text: string, mode: WatchMode = DEFAULT_WATCH_MODE): Promise<WatchAddResult> {
  const { tokens, invalid } = parseShareTokens(text);
  const result: WatchAddResult = { added: [], already: [], invalid, failed: [] };
  const existing = new Set((await loadWatches()).map((w) => w.token));
  for (const token of tokens) {
    if (existing.has(token)) {
      result.already.push(token);
      continue;
    }
    const res = await walkShareInTab(token, { fresh: true }).catch((e) => ({ ok: false as const, error: errorText(e) }));
    if (!res.ok) {
      result.failed.push({ token, error: describeError(res.error) });
      continue;
    }
    const watch = newWatch(token, res, mode, Date.now());
    const stored = await mutateWatches((watches) => {
      if (watches.some((w) => w.token === token)) return false;
      watches.push(watch);
      return true;
    });
    if (!stored) {
      result.already.push(token);
      continue;
    }
    result.added.push({ token, shareName: watch.shareName, files: res.files.length });
    await logEvent(
      'info',
      `「${watch.shareName}」を見張りに足しました（今ある ${res.files.length}件を基準に、これから足されたファイルを扱います）`,
    );
  }
  return result;
}

export function removeWatch(token: string): Promise<boolean> {
  return mutateWatches((watches) => {
    const i = watches.findIndex((w) => w.token === token);
    if (i < 0) return false;
    watches.splice(i, 1);
    return true;
  });
}

export function setWatchMode(token: string, mode: WatchMode): Promise<void> {
  return mutateWatches((watches) => {
    const w = watches.find((x) => x.token === token);
    if (w) w.mode = mode;
  });
}

/** 「知らせるだけ」で見つけた新着をキューに足す。全部終わっていれば開始する（「追加して開始」と同じ決まり） */
export async function addPending(token: string): Promise<AddFilesResult> {
  const watch = (await loadWatches()).find((w) => w.token === token);
  if (!watch) throw new Error('見張りに無い共有です（専用ページを読み込み直してください）');
  const pendingIds = new Set(watch.pending.map((f) => f.id));
  const counts = await addWalkedToQueue(sharesToAdd(watch, watch.pending));
  // 足している間に見つけた新着は残す
  await mutateWatches((watches) => {
    const w = watches.find((x) => x.token === token);
    if (w) w.pending = w.pending.filter((f) => !pendingIds.has(f.id));
  });
  // 開始の前に JD2 につながるかを確かめるので（つながらないと数秒かかる）、結果は待たずに画面へ返す
  if (counts.added > 0) inBackground('新着を足した後の開始', startIfIdle(`「${watch.shareName}」の新着を追加したので`));
  return counts;
}

/** 「知らせるだけ」で見つけた新着を見送る（キューに足さない。新着としては二度と出さない） */
export function dismissPending(token: string): Promise<void> {
  return mutateWatches((watches) => {
    const w = watches.find((x) => x.token === token);
    if (w) w.pending = [];
  });
}

/** 「今すぐ確かめる」。token が無ければ全部（1つずつ）。利用者が頼んだときなので、要れば固定タブも開く */
export async function checkWatchesNow(token?: string): Promise<WatchCheckResult[]> {
  const targets = (await loadWatches()).filter((w) => token === undefined || w.token === token);
  const results: WatchCheckResult[] = [];
  for (const w of targets) results.push(await checkOne(w.token, false));
  return results;
}

let dueRunning = false;

/** 間隔が過ぎた共有を、古い順に1つずつ読み直す（1分ごとの見回りから呼ぶ） */
export async function checkDueWatches(): Promise<void> {
  if (dueRunning) return;
  dueRunning = true;
  try {
    const { watchIntervalHours } = await loadSettings();
    const due = dueWatches(await loadWatches(), watchIntervalHours * 3_600_000, Date.now());
    for (const [i, w] of due.entries()) {
      const res = await checkOne(w.token, true);
      // 埋め込みもドライブのタブも使えなければ、ほかの共有も読めない。まとめて後で読み直す
      if (res.error === 'frame_unavailable') {
        await markFailed(
          due.slice(i + 1).map((x) => x.token),
          res.error,
        );
        break;
      }
    }
  } finally {
    dueRunning = false;
  }
}

function markFailed(tokens: string[], error: string): Promise<void> {
  if (tokens.length === 0) return Promise.resolve();
  const set = new Set(tokens);
  const now = Date.now();
  return mutateWatches((watches) => {
    for (const [i, w] of watches.entries()) if (set.has(w.token)) watches[i] = applyFailure(w, error, now);
  });
}

function checkOne(token: string, background: boolean): Promise<WatchCheckResult> {
  const running = inFlight.get(token);
  if (running) return running;
  const p = doCheck(token, background).finally(() => inFlight.delete(token));
  inFlight.set(token, p);
  return p;
}

async function doCheck(token: string, background: boolean): Promise<WatchCheckResult> {
  const res = await walkShareInTab(token, { fresh: true, noNewTab: background }).catch((e) => ({
    ok: false as const,
    error: errorText(e),
  }));
  const now = Date.now();
  if (!res.ok) {
    const error = res.error;
    const found = await mutateWatches((watches) => {
      const i = watches.findIndex((w) => w.token === token);
      if (i < 0) return null;
      watches[i] = applyFailure(watches[i], error, now);
      return watches[i];
    });
    if (found) await logEvent('warn', `見張っている「${found.shareName}」を読み直せませんでした: ${describeError(error)}`);
    return { token, fresh: 0, added: 0, error };
  }

  // 読んでいる間に扱いが変わった・外されたときは、今の見張りに当てる
  const applied = await mutateWatches((watches) => {
    const i = watches.findIndex((w) => w.token === token);
    if (i < 0) return null;
    const r = applySuccess(watches[i], res, now);
    watches[i] = r.watch;
    return r;
  });
  if (!applied) return { token, fresh: 0, added: 0 };
  const { watch, fresh } = applied;
  const warning = truncatedText(res.truncated);
  if (warning) await logEvent('warn', `見張っている「${watch.shareName}」は${warning}`);
  if (fresh.length === 0) return { token, fresh: 0, added: 0 };

  const bytes = formatBytes(fresh.reduce((sum, f) => sum + (f.size ?? 0), 0));
  if (watch.mode === 'notify') {
    await logEvent(
      'info',
      `見張っている「${watch.shareName}」に新着 ${fresh.length}件（${bytes}）。専用ページの「見張り」で追加できます`,
    );
    await notify(
      `watch:${token}`,
      '見張っている共有に新着',
      `「${watch.shareName}」に ${fresh.length}件（${bytes}）。押すと専用ページで追加できます`,
    );
    return { token, fresh: fresh.length, added: 0 };
  }

  const counts = await addWalkedToQueue(sharesToAdd(watch, fresh));
  const skipped = fresh.length - counts.added;
  await logEvent(
    'info',
    `見張っている「${watch.shareName}」の新着 ${fresh.length}件をキューに追加しました（追加 ${counts.added}件・${formatBytes(counts.addedBytes)}${skipped ? `、キューにある・同じ中身のため省いた ${skipped}件` : ''}）`,
  );
  if (counts.added > 0) {
    await notify(
      `watch:${token}`,
      '見張っている共有に新着',
      `「${watch.shareName}」の ${counts.added}件（${formatBytes(counts.addedBytes)}）をキューに追加しました`,
    );
    if (watch.mode === 'start') await startIfIdle(`「${watch.shareName}」の新着を追加したので`);
  }
  return { token, fresh: fresh.length, added: counts.added };
}

/** 全部終わっていた（または一度も開始していない）なら開始する。利用者が止めたときは始めない */
async function startIfIdle(why: string): Promise<void> {
  if (!shouldAutoStart(await readEngine())) return;
  try {
    await start();
    await logEvent('info', `${why}、処理を開始しました`);
  } catch (e) {
    // JD2 につながらないなど。start が理由をログに残し、全体の状態にも出す
    await logEvent('warn', `${why}開始しようとしましたが、開始できませんでした: ${errorText(e)}`);
  }
}
