/**
 * 共有の見張りを動かす役（登録・読み直し・新着の追加と知らせ）。storage・Linkex・キュー・開始・通知は
 * deps から受け取り、ここでは chrome を直接使わない（テストで差し替えて流れを確かめるため。つなぐのは background/watch.ts）。
 * 決まり（新着の判定・読む時刻・保存先・開始してよいか）は share-watch.ts
 */
import { createSerial } from './async.ts';
import { describeError, errorText, isLinkexUnreachable } from './error-text.ts';
import { formatBytes } from './files.ts';
import type { EngineState, EventEntry } from './queue';
import type { AddCounts, WalkedShare } from './queue-add';
import {
  applyFailure,
  applySuccess,
  DEFAULT_WATCH_MODE,
  dueWatches,
  newWatch,
  normalizeWatches,
  sharesToAdd,
  shouldAutoStart,
  type WalkedSnapshot,
  type WatchAddResult,
  type WatchCheckResult,
  type WatchedShare,
  type WatchMode,
} from './share-watch.ts';
import { parseShareTokens } from './share-url.ts';
import { truncatedText } from './walk.ts';

/** 共有を読んだ結果（walkShareInTab の結果のうち使う分） */
export type WatchWalkResult = ({ ok: true } & WalkedSnapshot) | { ok: false; error: string };

export interface WatchDeps {
  /** 保存してある見張りの一覧（そろえる前の値） */
  load(): Promise<unknown>;
  save(watches: WatchedShare[]): Promise<void>;
  /**
   * 共有を今の中身で読む。background なら見回りからの読み直しで、固定タブを新しく開かない
   * （利用者が頼んだ登録・「いま読み直す」は false）
   */
  walk(token: string, opts: { background: boolean }): Promise<WatchWalkResult>;
  addToQueue(shares: WalkedShare[]): Promise<AddCounts>;
  readEngine(): Promise<EngineState | undefined>;
  /** 処理を開始する（JD2 につながらなければ例外） */
  start(): Promise<void>;
  notify(id: string, title: string, message: string): Promise<void>;
  log(level: EventEntry['level'], message: string): Promise<void>;
  /** 設定「見張りの間隔」（時間） */
  intervalHours(): Promise<number>;
  /** 待たずに走らせる（失敗はログに残す） */
  background(what: string, p: Promise<unknown>): void;
  now?(): number;
}

export function createWatchRunner(deps: WatchDeps) {
  const now = deps.now ?? Date.now;
  // 見張りの一覧の書き換えは1本にまとめる（読み直しの結果と、画面からの扱いの変更・解除が重なっても消えないように）
  const serial = createSerial();
  const loadWatches = async () => normalizeWatches(await deps.load());
  const mutateWatches = <T>(fn: (watches: WatchedShare[]) => T): Promise<T> =>
    serial(async () => {
      const watches = await loadWatches();
      const result = fn(watches);
      await deps.save(watches);
      return result;
    });
  const walk = (token: string, background: boolean): Promise<WatchWalkResult> =>
    deps.walk(token, { background }).catch((e) => ({ ok: false as const, error: errorText(e) }));

  /** 読み直している最中の共有（同じ共有を同時に2回読まない。「いま読み直す」は読んでいる最中の結果を待つ） */
  const inFlight = new Map<string, Promise<WatchCheckResult>>();
  let dueRunning = false;

  /** 全部終わっていた（または一度も開始していない）なら開始する。利用者が止めたときは始めない */
  async function startIfIdle(why: string): Promise<void> {
    if (!shouldAutoStart(await deps.readEngine())) return;
    try {
      await deps.start();
      await deps.log('info', `${why}、処理を開始しました`);
    } catch (e) {
      // JD2 につながらないなど。start が理由をログに残し、全体の状態にも出す
      await deps.log('warn', `${why}開始しようとしましたが、開始できませんでした: ${errorText(e)}`);
    }
  }

  function checkOne(token: string, background: boolean): Promise<WatchCheckResult> {
    const running = inFlight.get(token);
    if (running) return running;
    const p = doCheck(token, background).finally(() => inFlight.delete(token));
    inFlight.set(token, p);
    return p;
  }

  async function doCheck(token: string, background: boolean): Promise<WatchCheckResult> {
    const res = await walk(token, background);
    const at = now();
    if (!res.ok) {
      const error = res.error;
      const found = await mutateWatches((watches) => {
        const i = watches.findIndex((w) => w.token === token);
        if (i < 0) return null;
        watches[i] = applyFailure(watches[i], error, at);
        return watches[i];
      });
      if (found) await deps.log('warn', `見張っている「${found.shareName}」を読み直せませんでした: ${describeError(error)}`);
      return { token, fresh: 0, added: 0, error };
    }

    // 読んでいる間に扱いが変わった・外されたときは、今の見張りに当てる
    const applied = await mutateWatches((watches) => {
      const i = watches.findIndex((w) => w.token === token);
      if (i < 0) return null;
      const r = applySuccess(watches[i], res, at);
      watches[i] = r.watch;
      return r;
    });
    if (!applied) return { token, fresh: 0, added: 0 };
    const { watch, fresh } = applied;
    const warning = truncatedText(res.truncated);
    if (warning) await deps.log('warn', `見張っている「${watch.shareName}」は${warning}`);
    if (fresh.length === 0) return { token, fresh: 0, added: 0 };

    const bytes = formatBytes(fresh.reduce((sum, f) => sum + (f.size ?? 0), 0));
    if (watch.mode === 'notify') {
      await deps.log(
        'info',
        `見張っている「${watch.shareName}」に新着 ${fresh.length}件（${bytes}）。専用ページの「見張り」で追加できます`,
      );
      await deps.notify(
        `watch:${token}`,
        '見張っている共有に新着',
        `「${watch.shareName}」に ${fresh.length}件（${bytes}）。押すと専用ページで追加できます`,
      );
      return { token, fresh: fresh.length, added: 0 };
    }

    const counts = await deps.addToQueue(sharesToAdd(watch, fresh));
    const skipped = fresh.length - counts.added;
    await deps.log(
      'info',
      `見張っている「${watch.shareName}」の新着 ${fresh.length}件をキューに追加しました（追加 ${counts.added}件・${formatBytes(counts.addedBytes)}${skipped ? `、キューにある・同じ中身のため省いた ${skipped}件` : ''}）`,
    );
    if (counts.added > 0) {
      await deps.notify(
        `watch:${token}`,
        '見張っている共有に新着',
        `「${watch.shareName}」の ${counts.added}件（${formatBytes(counts.addedBytes)}）をキューに追加しました`,
      );
      if (watch.mode === 'start') await startIfIdle(`「${watch.shareName}」の新着を追加したので`);
    }
    return { token, fresh: fresh.length, added: counts.added };
  }

  return {
    /** 共有を見張りに足す。今の中身を読んで基準にする（利用者が頼んだときなので、要れば固定タブも開く） */
    async addWatches(text: string, mode: WatchMode = DEFAULT_WATCH_MODE): Promise<WatchAddResult> {
      const { tokens, invalid } = parseShareTokens(text);
      const result: WatchAddResult = { added: [], already: [], invalid, failed: [] };
      const existing = new Set((await loadWatches()).map((w) => w.token));
      for (const token of tokens) {
        if (existing.has(token)) {
          result.already.push(token);
          continue;
        }
        const res = await walk(token, false);
        if (!res.ok) {
          result.failed.push({ token, error: describeError(res.error) });
          continue;
        }
        const watch = newWatch(token, res, mode, now());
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
        await deps.log(
          'info',
          `「${watch.shareName}」を見張りに足しました（今ある ${res.files.length}件を基準に、これから足されたファイルを扱います）`,
        );
      }
      return result;
    },

    removeWatch(token: string): Promise<boolean> {
      return mutateWatches((watches) => {
        const i = watches.findIndex((w) => w.token === token);
        if (i < 0) return false;
        watches.splice(i, 1);
        return true;
      });
    },

    setWatchMode(token: string, mode: WatchMode): Promise<void> {
      return mutateWatches((watches) => {
        const w = watches.find((x) => x.token === token);
        if (w) w.mode = mode;
      });
    },

    /** 「知らせるだけ」で見つけた新着をキューに足す。全部終わっていれば開始する（「追加して開始」と同じ決まり） */
    async addPending(token: string): Promise<AddCounts> {
      const watch = (await loadWatches()).find((w) => w.token === token);
      if (!watch) throw new Error('見張りに無い共有です（専用ページを読み込み直してください）');
      const pendingIds = new Set(watch.pending.map((f) => f.id));
      const counts = await deps.addToQueue(sharesToAdd(watch, watch.pending));
      // 足している間に見つけた新着は残す
      await mutateWatches((watches) => {
        const w = watches.find((x) => x.token === token);
        if (w) w.pending = w.pending.filter((f) => !pendingIds.has(f.id));
      });
      // 開始の前に JD2 につながるかを確かめるので（つながらないと数秒かかる）、結果は待たずに画面へ返す
      if (counts.added > 0) deps.background('新着を足した後の開始', startIfIdle(`「${watch.shareName}」の新着を追加したので`));
      return counts;
    },

    /** 「知らせるだけ」で見つけた新着を見送る（キューに足さない。新着としては二度と出さない） */
    dismissPending(token: string): Promise<void> {
      return mutateWatches((watches) => {
        const w = watches.find((x) => x.token === token);
        if (w) w.pending = [];
      });
    },

    /** 「いま読み直す」。token が無ければ全部（1つずつ）。利用者が頼んだときなので、要れば固定タブも開く */
    async checkWatchesNow(token?: string): Promise<WatchCheckResult[]> {
      const targets = (await loadWatches()).filter((w) => token === undefined || w.token === token);
      const results: WatchCheckResult[] = [];
      for (const w of targets) results.push(await checkOne(w.token, false));
      return results;
    },

    /** 間隔が過ぎた共有を、古い順に1つずつ読み直す（1分ごとの見回りから呼ぶ） */
    async checkDueWatches(): Promise<void> {
      if (dueRunning) return;
      dueRunning = true;
      try {
        const due = dueWatches(await loadWatches(), (await deps.intervalHours()) * 3_600_000, now());
        for (const [i, w] of due.entries()) {
          const res = await checkOne(w.token, true);
          // 埋め込みもドライブのタブも使えない・Linkex のページがエラー画面なら、ほかの共有も読めない。まとめて後で読み直す
          if (res.error !== undefined && isLinkexUnreachable(res.error)) {
            const rest = new Set(due.slice(i + 1).map((x) => x.token));
            if (rest.size > 0) {
              const at = now();
              await mutateWatches((watches) => {
                for (const [j, x] of watches.entries()) if (rest.has(x.token)) watches[j] = applyFailure(x, res.error!, at);
              });
            }
            break;
          }
        }
      } finally {
        dueRunning = false;
      }
    },
  };
}

export type WatchRunner = ReturnType<typeof createWatchRunner>;
