/**
 * JD2 に渡した件の見届けで、1件ごとに「どうするか」を決める（storage や JD2 は触らない）。
 * 呼び出し・書き込みは background/jd-monitor.ts が受け持つ
 */
import { jdLinkState, type JdLinkLike } from './jd2-status.ts';
import { formatBytes } from './files.ts';
import type { EventEntry, QueueItem } from './queue';

/** JD2で動いているのにこの時間進まなければ、止めて動かし直す。動かし直してもまた進まなければ、やり直す */
export const STUCK_MS = 10 * 60_000;

/** 1件の JD2 リンクの、進まないかの見張り */
export interface StuckWatch {
  bytes: number;
  since: number;
  nudged: boolean;
}

export interface WatchedLink extends JdLinkLike {
  running?: boolean;
  speed?: number;
  status?: string;
}

/**
 * 動いているのに進まないリンクを見張る。
 * ok: そのまま / nudge: 止めて動かし直す / give-up: 失敗としてやり直す。next は次に覚えておく見張り（無ければ消す）
 */
export function stuckStep(
  prev: StuckWatch | undefined,
  link: WatchedLink,
  now: number,
): { verdict: 'ok' | 'nudge' | 'give-up'; next: StuckWatch | undefined } {
  const bytes = link.bytesLoaded ?? 0;
  if ((link.speed ?? 0) > 0) return { verdict: 'ok', next: undefined };
  // 動いていない（JD2 の待ちなど）あいだは時間を数え直すだけで、動かし直し済みの印は残す。
  // 消すと、動かし直した直後の待ちで印が消え、10分ごとの動かし直しを繰り返してやり直しに進まない
  if (!link.running) return { verdict: 'ok', next: prev ? { ...prev, since: now } : undefined };
  if (!prev || bytes !== prev.bytes) return { verdict: 'ok', next: { bytes, since: now, nudged: false } };
  if (now - prev.since < STUCK_MS) return { verdict: 'ok', next: prev };
  if (!prev.nudged) return { verdict: 'nudge', next: { ...prev, nudged: true, since: now } };
  return { verdict: 'give-up', next: undefined };
}

/** 最後に JD2 の一覧で見た、そのリンクの受け取り量と速さ */
export interface LastSeen {
  bytes: number;
  /** バイト/秒 */
  speed: number;
  at: number;
  /** 最後に見たとき、JD2 で動いていたか（無効・スキップ・止められていたら false） */
  running: boolean;
}

/** 消えるまでの間に受け取れたとみなす量の、速さからの見込みに掛けるゆとり */
const SPEED_SLACK = 2;

/**
 * JD2 の一覧から消えた件が、消える前に受け取り終えていたと言えるか。
 * - complete: 受け取り終えていた（最後に見た量で足りている、または最後に見た速さなら消えるまでに受け取れた）
 * - incomplete: 受け取り終えていない（手で消された・止まったまま消えた、など）
 * - unknown: 確かめられない（大きさが分からない・最後に見た量を覚えていない）
 */
export function missingVerdict(
  expected: number | null,
  seen: LastSeen | undefined,
  now: number,
): 'complete' | 'incomplete' | 'unknown' {
  if (expected === null || expected <= 0 || !seen) return 'unknown';
  if (seen.bytes >= expected) return 'complete';
  if (!seen.running || seen.speed <= 0) return 'incomplete';
  const reachable = seen.bytes + (seen.speed * Math.max(0, now - seen.at) * SPEED_SLACK) / 1000;
  return reachable >= expected ? 'complete' : 'incomplete';
}

/** 受け取るべき大きさ（CDN が配っている大きさ。無ければ共有一覧の大きさ） */
export function expectedSize(item: Pick<QueueItem, 'fileSize' | 'size'>): number | null {
  return item.fileSize ?? item.size ?? null;
}

const HELD_NOTE = 'JD2で無効・スキップにされています（JD2で有効に戻すと続きます）';

/** 1件の判定結果。jd-monitor.ts がまとめて書き込む */
export interface Decision {
  /** 件に書く変更（無ければ書かない） */
  patch?: Partial<QueueItem>;
  /** 処理ログ */
  log?: [EventEntry['level'], string];
  /** ダウンロード済みとして中身を記録する */
  remember?: boolean;
  /** JD2 の一覧から（落としかけのファイルごと）外す */
  discard?: boolean;
  /** 止めて動かし直す */
  nudge?: boolean;
  /** 進み具合を保存したことにする（保存の間引きの起点） */
  progressSaved?: boolean;
}

export interface DecideInput {
  item: QueueItem;
  link: WatchedLink | undefined;
  /** 進まない件の見張りの判定 */
  stuck: 'ok' | 'nudge' | 'give-up';
  /** 一覧から消えたままの時間と、完了とみなすまでの待ち */
  missingFor: number;
  confirmMs: number;
  /** 最後に一覧で見たときの様子（消えた件の判定に使う） */
  lastSeen: LastSeen | undefined;
  now: number;
  /** 進み具合だけの変化を保存してよい頃合いか */
  progressDue: boolean;
  /** 試す回数の上限 */
  maxAttempts: number;
}

/** JD2 の一覧で見たリンクから、その件をどうするかを決める */
export function decideDownload(input: DecideInput): Decision {
  const { item, link, stuck, now } = input;
  const state = jdLinkState(link, item.fileSize ?? null);
  const progress: Partial<QueueItem> = link
    ? {
        totalLength: link.bytesTotal && link.bytesTotal > 0 ? link.bytesTotal : undefined,
        completedLength: link.bytesLoaded ?? 0,
      }
    : {};
  const out: Decision = {};
  if (stuck === 'nudge') {
    out.nudge = true;
    out.log = ['warn', `JD2で${STUCK_MS / 60_000}分以上進まないため、止めて動かし直します: ${item.name}`];
  }

  if (state === 'missing') {
    // 一覧から消えている（JD2の設定で完了後に自動で片付けられた・手で消された）。
    // JD2 の起動直後などは一覧が一時的に空で返ることがあるので、消えたままなのを確かめてから決める
    if (input.missingFor < input.confirmMs) return {};
    const expected = expectedSize(item);
    const verdict = missingVerdict(expected, input.lastSeen, now);
    if (verdict === 'complete') {
      return {
        remember: true,
        patch: { state: 'done', jdId: undefined, note: 'JD2の一覧になし' },
        log: ['info', `完了（JD2の一覧になし）: ${item.name}`],
      };
    }
    if (verdict === 'incomplete') {
      // 受け取り終える前に消えた（手で消した・JD2 が片付けた）。取り直せるよう失敗にし、ダウンロード済みとは記録しない
      const got = formatBytes(input.lastSeen?.bytes ?? 0);
      return {
        patch: {
          state: 'error',
          jdId: undefined,
          note: undefined,
          error: `JD2の一覧から、受け取り終える前に消えました（${got} / ${formatBytes(expected)}）。取り直すなら「再試行」を押してください`,
        },
        log: ['warn', `JD2の一覧から、受け取り終える前に消えました: ${item.name}（${got} / ${formatBytes(expected)}）`],
      };
    }
    // 確かめられない。完了とみなすが、取り直せるようダウンロード済みとは記録しない
    return {
      patch: { state: 'done', jdId: undefined, note: 'JD2の一覧になし（受け取った量は確かめられませんでした）' },
      log: ['info', `完了（JD2の一覧になし。受け取った量は確かめられませんでした）: ${item.name}`],
    };
  }
  if (state === 'held') {
    // 利用者の操作かもしれないので、失敗にして落としかけのファイルを消したりはせず、知らせるだけにする
    if (item.note === HELD_NOTE) return out;
    return {
      ...out,
      patch: { ...progress, note: HELD_NOTE },
      log: ['warn', `JD2で無効・スキップにされたため、待っています: ${item.name}`],
    };
  }
  if (state === 'done') {
    return { remember: true, patch: { ...progress, state: 'done', jdId: undefined }, log: ['info', `完了: ${item.name}`] };
  }
  if (state === 'failed' || state === 'truncated' || stuck === 'give-up') {
    const attempts = item.attempts + 1;
    const reason =
      stuck === 'give-up'
        ? `動かし直しても${STUCK_MS / 60_000}分以上進みませんでした`
        : state === 'truncated'
          ? `途中で切れました（${formatBytes(Math.max(link?.bytesLoaded ?? 0, link?.bytesTotal ?? 0))} / ${formatBytes(item.fileSize ?? null)}）`
          : link?.status || '不明';
    const final = attempts >= input.maxAttempts;
    return {
      discard: true,
      patch: {
        ...progress,
        attempts,
        jdId: undefined,
        state: final ? 'error' : 'retry',
        error: `JD2でのダウンロード失敗: ${reason}`,
      },
      log: [final ? 'error' : 'warn', `JD2でのダウンロード失敗: ${item.name} — ${reason}`],
    };
  }
  // 進み具合だけなら、変わっていて、前に保存してから時間がたったときだけ書く
  const changed = progress.totalLength !== item.totalLength || progress.completedLength !== (item.completedLength ?? 0);
  // 無効・スキップから戻ったら、そのメモは消す
  const unheld = item.note?.startsWith('JD2で無効・スキップ') ?? false;
  if ((changed && (input.progressDue || progress.totalLength !== item.totalLength)) || unheld) {
    return { ...out, patch: { ...progress, ...(unheld ? { note: undefined } : {}) }, progressSaved: true };
  }
  return out;
}
