/**
 * 共有の見張り（登録した共有を間をおいて読み直し、新しく足されたファイルだけを扱う）の決まり。
 * storage や Linkex は触らない（読み直し・保存は background/watch.ts）。
 *
 * 新着かどうかは、共有の中のファイルID（sourceFileId）で決める。登録した時点の中身を基準（knownIds）にし、
 * 読み直すたびに見つけた新着を基準に足す。中身が同じファイルを省くのは、キューに足すときの決まり（queue-add.ts）に任せる
 */
import { singleTopFolder } from './files.ts';
import type { EngineState } from './queue';
import type { WalkedShare } from './queue-add';
import type { WalkedFile, WalkTruncated } from './walk';

/** chrome.storage.local のキー */
export const WATCHES_KEY = 'watches';

/**
 * 新着の扱い。
 * - start: キューに足し、全部終わっていた（または一度も開始していない）なら開始する
 * - add: キューに足すだけ
 * - notify: キューに足さず「新着」として残し、専用ページで追加するか見送るかを選ぶ
 */
export type WatchMode = 'start' | 'add' | 'notify';

export const WATCH_MODES: Record<WatchMode, { label: string; hint: string }> = {
  start: {
    label: '追加して開始',
    hint: '新着をキューに足し、全部終わっていれば開始します（一時停止中は足すだけ）',
  },
  add: { label: '追加だけ', hint: '新着をキューに足します（開始はしません）' },
  notify: { label: '知らせるだけ', hint: 'キューには足さず、通知と専用ページで知らせます' },
};

export const DEFAULT_WATCH_MODE: WatchMode = 'start';

/** 読み直しに失敗したら、間隔を待たずにこの時間の後で読み直す */
export const WATCH_RETRY_MS = 30 * 60_000;

export interface WatchedShare {
  token: string;
  shareName: string;
  mode: WatchMode;
  /**
   * 登録したとき、共有の中身が全部1つのフォルダの下にあれば、そのフォルダの名前。
   * そのフォルダの下の新着は、共有全体を追加したときと同じく共有名の段を飛ばして保存する
   */
  topFolder: string | null;
  /** 新着ではないファイルID（登録した時点の中身と、それから見つけた新着） */
  knownIds: string[];
  addedAt: number;
  /** 最後に読めた時刻（次に読む時刻の起点） */
  checkedAt?: number;
  /** 最後に読もうとした時刻（失敗したときの読み直しの起点） */
  attemptAt?: number;
  /** 最後に読めなかった理由（読めたら消す） */
  error?: string;
  /** 「知らせるだけ」で見つけ、まだ追加も見送りもしていない新着 */
  pending: WalkedFile[];
  /** 最後に新着を見つけたとき */
  lastFound?: { at: number; count: number; bytes: number };
}

/** 読み直した共有（walkShareInTab の結果のうち使う分） */
export interface WalkedSnapshot {
  shareName: string;
  files: WalkedFile[];
  truncated?: WalkTruncated;
}

const isMode = (v: unknown): v is WatchMode => v === 'start' || v === 'add' || v === 'notify';

/** 登録する。今の中身を基準にするので、登録しただけでは何も新着にならない */
export function newWatch(token: string, walked: WalkedSnapshot, mode: WatchMode, now: number): WatchedShare {
  return {
    token,
    shareName: walked.shareName,
    mode,
    topFolder: singleTopFolder(walked.files),
    knownIds: walked.files.map((f) => f.id),
    addedAt: now,
    checkedAt: now,
    attemptAt: now,
    pending: [],
  };
}

/**
 * 読めたときの書き換え。新着（基準に無いファイル）を返し、基準に足す。
 * 読み切れたときは、共有から消えたファイルを基準から外す（読み切れなかったときは、読めなかった分を消したとみなさない）
 */
export function applySuccess(
  watch: WatchedShare,
  walked: WalkedSnapshot,
  now: number,
): { watch: WatchedShare; fresh: WalkedFile[] } {
  const known = new Set(watch.knownIds);
  const fresh = walked.files.filter((f) => !known.has(f.id));
  const truncated = Boolean(walked.truncated && (walked.truncated.deepFolders > 0 || walked.truncated.pagedFolders > 0));
  const knownIds = truncated ? [...watch.knownIds, ...fresh.map((f) => f.id)] : walked.files.map((f) => f.id);
  let pending = watch.pending;
  if (watch.mode === 'notify' && fresh.length > 0) {
    const pendingIds = new Set(pending.map((f) => f.id));
    pending = [...pending, ...fresh.filter((f) => !pendingIds.has(f.id))];
  }
  const next: WatchedShare = {
    ...watch,
    shareName: walked.shareName || watch.shareName,
    knownIds,
    checkedAt: now,
    attemptAt: now,
    pending,
  };
  delete next.error;
  if (fresh.length > 0) {
    next.lastFound = { at: now, count: fresh.length, bytes: fresh.reduce((sum, f) => sum + (f.size ?? 0), 0) };
  }
  return { watch: next, fresh };
}

/** 読めなかったときの書き換え（基準と最後に読めた時刻は変えない） */
export function applyFailure(watch: WatchedShare, error: string, now: number): WatchedShare {
  return { ...watch, attemptAt: now, error };
}

/**
 * 次に読む時刻。ふだんは最後に読めた時刻＋間隔。
 * 失敗した後は、読もうとした時刻から WATCH_RETRY_MS 後（間隔が過ぎていても毎分は読み直さない）
 */
export function nextCheckAt(watch: WatchedShare, intervalMs: number): number {
  if (watch.error !== undefined && watch.attemptAt !== undefined) return watch.attemptAt + WATCH_RETRY_MS;
  return (watch.checkedAt ?? watch.addedAt) + intervalMs;
}

/** 画面に出す時刻。今日なら「9:05」、ほかの日は「12/5 23:59」 */
export function clockText(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 次に読む予定（画面に出す文） */
export function nextCheckText(watch: WatchedShare, intervalMs: number, now: number): string {
  const at = nextCheckAt(watch, intervalMs);
  if (at <= now) return 'まもなく読み直します';
  return watch.error !== undefined ? `${clockText(at, now)} ごろ読み直します` : `次は ${clockText(at, now)} ごろ`;
}

/** 読む時刻が来た共有を、最後に読めたのが古い順に */
export function dueWatches(watches: WatchedShare[], intervalMs: number, now: number): WatchedShare[] {
  return watches
    .filter((w) => nextCheckAt(w, intervalMs) <= now)
    .sort((a, b) => (a.checkedAt ?? a.addedAt) - (b.checkedAt ?? b.addedAt));
}

/**
 * 新着をキューに足す形にする。登録したときのフォルダ（topFolder）の下は共有名の段を飛ばし、
 * それ以外（共有のいちばん上や、別のフォルダ）は共有名の下に置く（基準フォルダの直下にばらけないように）
 */
export function sharesToAdd(watch: WatchedShare, files: WalkedFile[]): WalkedShare[] {
  const top = watch.topFolder;
  const inTop = top === null ? [] : files.filter((f) => f.folders[0] === top);
  const rest = top === null ? files : files.filter((f) => f.folders[0] !== top);
  const shares: WalkedShare[] = [];
  if (inTop.length > 0) shares.push({ token: watch.token, shareName: watch.shareName, files: inTop, collapseRoot: true });
  if (rest.length > 0) shares.push({ token: watch.token, shareName: watch.shareName, files: rest, collapseRoot: false });
  return shares;
}

/**
 * 「追加して開始」で開始してよいか。全部終わった後と、一度も開始していない（状態が無い・古い版の状態）ときだけ。
 * 利用者が一時停止したとき・JD2 につながらないなどで止まったときは、勝手に始めない。
 * 動いているときは、足した件をそのまま拾うので始め直さない
 */
export function shouldAutoStart(engine: EngineState | undefined): boolean {
  if (!engine) return true;
  if (!engine.paused) return false;
  return engine.status === 'finished' || engine.status === undefined;
}

function normalizeFile(v: unknown): WalkedFile | null {
  const f = v as Partial<WalkedFile> | null;
  if (!f || typeof f.id !== 'string' || typeof f.name !== 'string') return null;
  return {
    id: f.id,
    name: f.name,
    size: typeof f.size === 'number' ? f.size : null,
    hash: typeof f.hash === 'string' ? f.hash : null,
    folders: Array.isArray(f.folders) ? f.folders.filter((d): d is string => typeof d === 'string') : [],
  };
}

/** 保存されていた見張りの一覧をそろえる（壊れた件・同じ共有の2件目は捨て、足りない値は補う） */
export function normalizeWatches(stored: unknown): WatchedShare[] {
  if (!Array.isArray(stored)) return [];
  const seen = new Set<string>();
  const out: WatchedShare[] = [];
  for (const raw of stored) {
    const w = raw as Partial<WatchedShare> | null;
    if (!w || typeof w.token !== 'string' || !w.token || seen.has(w.token)) continue;
    seen.add(w.token);
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const watch: WatchedShare = {
      token: w.token,
      shareName: typeof w.shareName === 'string' && w.shareName ? w.shareName : w.token,
      mode: isMode(w.mode) ? w.mode : DEFAULT_WATCH_MODE,
      topFolder: typeof w.topFolder === 'string' ? w.topFolder : null,
      knownIds: Array.isArray(w.knownIds) ? w.knownIds.filter((id): id is string => typeof id === 'string') : [],
      addedAt: num(w.addedAt) ?? 0,
      pending: Array.isArray(w.pending) ? w.pending.map(normalizeFile).filter((f): f is WalkedFile => f !== null) : [],
    };
    const checkedAt = num(w.checkedAt);
    const attemptAt = num(w.attemptAt);
    if (checkedAt !== undefined) watch.checkedAt = checkedAt;
    if (attemptAt !== undefined) watch.attemptAt = attemptAt;
    if (typeof w.error === 'string') watch.error = w.error;
    const lf = w.lastFound;
    if (lf && num(lf.at) !== undefined && num(lf.count) !== undefined && num(lf.bytes) !== undefined) {
      watch.lastFound = { at: lf.at, count: lf.count, bytes: lf.bytes };
    }
    out.push(watch);
  }
  return out;
}

/** watch.add の応答 */
export interface WatchAddResult {
  /** 足した共有（files は基準にしたファイルの数） */
  added: { token: string; shareName: string; files: number }[];
  /** もう見張っていた共有 */
  already: string[];
  /** 共有URLとして読めなかった行 */
  invalid: string[];
  /** 読めなかった共有（error は原因と対処がわかる文） */
  failed: { token: string; error: string }[];
}

/** watch.check の応答（共有ごと） */
export interface WatchCheckResult {
  token: string;
  /** 見つけた新着の数 */
  fresh: number;
  /** キューに足した数（知らせるだけなら 0） */
  added: number;
  /** 読めなかったときの印（画面に出すときは describeError を通す） */
  error?: string;
}
