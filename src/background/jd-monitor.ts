/**
 * JD2 に渡した件の見届け。JD2 のダウンロード一覧を取り込み、完了・失敗・進まない件を反映する。
 */
import { jdLinkState, missingConfirmMs } from '../shared/jd2-status';
import { keepOnlyKeys } from '../shared/prune';
import { decideDownload, expectedSize, stuckStep, type LastSeen, type StuckWatch } from '../shared/jd-watch';
import type { QueueItem } from '../shared/queue';
import { loadSettings } from './settings-store';
import { Jd2ConnectionError } from '../shared/jd2-request';
import { MAX_ATTEMPTS, noteJdDown, runtime } from './engine-runtime';
import { errorText } from '../shared/error-text';
import { discardLinks, nudgeLinks, queryLinks } from './jd2';
import { notify } from './notify';
import { logEvent, logEvents, readEngine, readQueue, rememberHashes, updateItems } from './store';

/** ダウンロード中の件がどれもこの時間進まなければ、知らせる（JD2が確認を待っている・止められているなど） */
const STALL_NOTICE_MS = 15 * 60_000;

/** 一覧から消えているのに最初に気づいた時刻（JD2のリンクID →） */
const missingSince = new Map<string, number>();
/** 最初に JD2 の一覧を取れた時刻・最後に取れなかった時刻（消えた件をすぐ完了とみなしてよいかを決める） */
let firstListOkAt = 0;
let lastListFailAt = 0;

/** 進み具合だけの変化は、この間隔より短くは保存しない（画面はJD2から直接取っている） */
const PROGRESS_SAVE_MS = 30_000;
const progressSavedAt = new Map<string, number>();

/**
 * JD2のダウンロード状況を取り込み、完了・失敗を反映する。
 * キュー全体の書き込みは重く、書くたびに画面も描き直されるので、変更はまとめて1回で書く
 */
let refreshing: Promise<void> | null = null;
export function refreshDownloads(): Promise<void> {
  // 見回り（1分ごと）と指示役が同時に取り込むと、同じ失敗を二重に数えかねないので1本にまとめる
  refreshing ??= doRefreshDownloads().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

/**
 * ダウンロード中の件がどれも長く進まなければ、処理ログと通知で知らせる（1回だけ）。
 * 見張りの状態は runtime.stall（「開始」で消す）
 */
async function watchStall(loaded: number, active: number): Promise<void> {
  if (active === 0) {
    runtime.stall = null;
    return;
  }
  if (!runtime.stall || loaded > runtime.stall.bytes) {
    runtime.stall = { bytes: loaded, since: Date.now(), noticed: false };
    return;
  }
  runtime.stall.bytes = loaded;
  if (runtime.stall.noticed || Date.now() - runtime.stall.since < STALL_NOTICE_MS) return;
  runtime.stall.noticed = true;
  const minutes = STALL_NOTICE_MS / 60_000;
  await logEvent('warn', `JD2のダウンロードが${minutes}分以上進んでいません（JD2が確認を待っている・止められているなど）`);
  await notify('stalled', 'ダウンロードが進んでいません', `JD2で${minutes}分以上進んでいません。JD2の画面を確認してください`);
}

/** 動いているのに進まないリンクの見張り（JD2のリンクID →） */
const stuckWatch = new Map<string, StuckWatch>();
/**
 * 最後に JD2 の一覧で見た、リンクの受け取り量と速さ（JD2のリンクID →）。
 * 一覧から消えた件が、消える前に受け取り終えていたかを見込むのに使う
 */
const lastSeen = new Map<string, LastSeen>();

/**
 * Service Worker が起き直した後は、最後に見た様子を覚えていない。保存してある進み具合（30秒ごと）で
 * 受け取り終えていたと分かるときだけ使い、分からなければ「確かめられない」にする
 * （保存が古いだけで、本当は受け取り終えていたかもしれないので、足りないとは決めつけない）
 */
function savedProgress(item: QueueItem): LastSeen | undefined {
  const expected = expectedSize(item);
  if (expected === null || (item.completedLength ?? 0) < expected) return undefined;
  return { bytes: item.completedLength ?? 0, speed: 0, at: item.updatedAt, running: false };
}

async function doRefreshDownloads(): Promise<void> {
  const items = (await readQueue()).filter((i) => i.state === 'downloading' && i.jdId);
  // ダウンロード中に外された件・別の段階に移った件の記録は、もう使わないので捨てる
  const liveJdIds = new Set(items.map((i) => i.jdId!));
  for (const map of [missingSince, stuckWatch, lastSeen]) keepOnlyKeys(map, liveJdIds);
  keepOnlyKeys(progressSavedAt, new Set(items.map((i) => i.id)));
  if (items.length === 0) return;
  let links: Awaited<ReturnType<typeof queryLinks>>;
  try {
    links = await queryLinks(items.map((i) => i.jdId!));
    runtime.jdDownSince = 0;
    firstListOkAt ||= Date.now();
  } catch (e) {
    lastListFailAt = Date.now();
    // JD2に一時的につながらない場合は次回また確認する。つながらないままが長く続いたら、
    // ダウンロード中の件しか残っていなくても（担当が JD2 を呼ばなくても）止めて知らせる。
    // 止まっている間は見回りが1分ごとに呼ぶので、そのたびに知らせないよう数えない
    if (e instanceof Jd2ConnectionError && !(await readEngine()).paused) await noteJdDown(e);
    return;
  }
  const byId = new Map(links.map((l) => [String(l.uuid), l]));
  const stillActive = items.filter((i) => jdLinkState(byId.get(i.jdId!), i.fileSize ?? null) === 'active');
  await watchStall(
    stillActive.reduce((sum, i) => sum + (byId.get(i.jdId!)?.bytesLoaded ?? 0), 0),
    stillActive.length,
  );
  const now = Date.now();
  const confirmMs = missingConfirmMs(now, firstListOkAt, lastListFailAt);
  const patches = new Map<string, Partial<QueueItem>>();
  /** 完了した件の中身（ダウンロード済みとして、まとめて1回で記録する） */
  const downloaded: { hash: string; name: string }[] = [];
  const logs: [Parameters<typeof logEvent>[0], string][] = [];
  // JD2があきらめたリンク。次の周回で新しいURLを発行して渡し直す（保存せずに取る件は保存しない）ので、
  // 落としかけのファイルごとJD2の一覧から消す
  const toDiscard: string[] = [];
  // 動いているのに進まないリンク。止めて動かし直す
  const toNudge: string[] = [];
  for (const item of items) {
    const jdId = item.jdId!;
    const link = byId.get(jdId);
    let stuck: 'ok' | 'nudge' | 'give-up' = 'ok';
    if (link && jdLinkState(link, item.fileSize ?? null) === 'active') {
      const step = stuckStep(stuckWatch.get(jdId), link, now);
      stuck = step.verdict;
      if (step.next) stuckWatch.set(jdId, step.next);
      else stuckWatch.delete(jdId);
    }
    let missingFor = 0;
    if (link) {
      missingSince.delete(jdId);
    } else {
      const since = missingSince.get(jdId) ?? now;
      missingSince.set(jdId, since);
      missingFor = now - since;
    }
    const decision = decideDownload({
      item,
      link,
      stuck,
      missingFor,
      confirmMs,
      lastSeen: lastSeen.get(jdId) ?? savedProgress(item),
      now,
      progressDue: now - (progressSavedAt.get(item.id) ?? 0) >= PROGRESS_SAVE_MS,
      maxAttempts: MAX_ATTEMPTS,
    });
    if (link) {
      lastSeen.set(jdId, {
        bytes: Math.max(link.bytesLoaded ?? 0, link.finished ? (link.bytesTotal ?? 0) : 0),
        speed: link.speed ?? 0,
        at: now,
        running: Boolean(link.running) || (link.speed ?? 0) > 0,
      });
    }
    if (decision.nudge) toNudge.push(jdId);
    if (decision.discard) toDiscard.push(jdId);
    if (decision.remember && item.hash) downloaded.push({ hash: item.hash, name: item.name });
    if (decision.log) logs.push(decision.log);
    if (decision.patch) {
      patches.set(item.id, decision.patch);
      if (decision.progressSaved) progressSavedAt.set(item.id, now);
    }
    // 見届けを終えた件の記録は捨てる
    if (decision.patch?.state) {
      missingSince.delete(jdId);
      lastSeen.delete(jdId);
      stuckWatch.delete(jdId);
    }
  }
  await rememberHashes(downloaded);
  // 確認しているあいだに外されたり状態が変わったりした件は書き換えない
  const jdIdOf = new Map(items.map((i) => [i.id, i.jdId]));
  await updateItems(patches, (i) => i.state === 'downloading' && i.jdId === jdIdOf.get(i.id));
  for (const [id, patch] of patches) if (patch.state) progressSavedAt.delete(id);
  await logEvents(logs);
  try {
    await nudgeLinks(toNudge, (await loadSettings()).forceStart);
  } catch (e) {
    await logEvent('warn', `JD2のリンクを動かし直せませんでした: ${errorText(e)}`);
  }
  try {
    await discardLinks(toDiscard);
  } catch (e) {
    await logEvent('warn', `JD2の一覧から外せませんでした: ${errorText(e)}`);
  }
}
