import type { ItemState, QueueItem } from './queue';

/**
 * 自分のストレージにコピーを置いている段階（保存〜削除）。この段階の件は、コピーが残らないよう
 * キューから外させない。画面の区分の「処理中」（GROUP_OF の active）には downloading も入るので、それとは別
 */
export const IN_STORAGE_STATES: ItemState[] = ['copying', 'copied', 'deleting'];
const WAITING_STATES: ItemState[] = ['pending', 'retry'];

export interface PickContext {
  /** いま担当が動いている件のID */
  running: Set<string>;
  /** 保存〜削除を同時に進める数 */
  parallel: number;
  /** 保存中のコピーの合計がこれを超えないようにする（バイト） */
  budgetBytes: number;
  /** JD2に渡しておく数（保存中の件も、すぐJD2に回るので数に入れる） */
  maxDownloads: number;
  /**
   * JD2の空き待ちのあいだに、先に保存しておく数（先読み）。
   * 保存まで済ませておき、JD2に空きができたらすぐURLを発行して渡す。省略時は 0
   */
  prefetch?: number;
  /** false なら新しい件は始めず、途中の件の再開だけをする（容量の空き待ちなど） */
  allowNew: boolean;
}

/**
 * 次に担当を付けて始める件のIDを返す。
 * 安全のための決まり:
 * - 同じ名前のファイルは同時に保存しない（コピーを名前で見分けているため、取り違えて消さないように）
 * - 保存中のコピーの合計が容量の枠を超えないようにする。サイズ不明の件は単独で進める
 * - キューの順番は飛ばさない（同じ名前の件だけは後回しにする）。大きい件がいつまでも始まらなくなるのを防ぐ
 *   （順番は「先に落とす」の順位が高い件が先。同じ順位どうしはキューに入った順）
 */
export function pickStarts(items: QueueItem[], ctx: PickContext): string[] {
  const starts: string[] = [];
  // 担当が付いたばかりで、まだ待ちの状態のままの件も、保存中と同じに数える
  const prep = items.filter((i) => IN_STORAGE_STATES.includes(i.state) || ctx.running.has(i.id));

  // 保存の途中で担当がいない件（Service Worker が止められた後など）は、まず再開する
  for (const i of prep) if (!ctx.running.has(i.id)) starts.push(i.id);
  if (!ctx.allowNew) return starts;

  let slots = ctx.parallel - ctx.running.size - starts.length;
  let downloads = items.filter((i) => i.state === 'downloading').length + prep.length;
  let busy = prep.length;
  let unknownBusy = prep.some((i) => i.size === null);
  let used = prep.reduce((sum, i) => sum + (i.size ?? 0), 0);
  const names = new Set(prep.map((i) => i.name));

  for (const i of byPriority(items)) {
    if (slots <= 0 || downloads >= ctx.maxDownloads + (ctx.prefetch ?? 0) || unknownBusy) break;
    if (!WAITING_STATES.includes(i.state) || ctx.running.has(i.id)) continue;
    if (names.has(i.name)) continue;
    if (i.size === null) {
      if (busy > 0) break;
      unknownBusy = true;
    } else if (busy > 0 && used + i.size > ctx.budgetBytes) {
      break;
    }
    starts.push(i.id);
    names.add(i.name);
    used += i.size ?? 0;
    busy++;
    slots--;
    downloads++;
  }
  return starts;
}

/** 始める順に並べる。「先に落とす」の順位が高い件を先にし、同じ順位どうしはキューの順のまま */
export function byPriority(items: QueueItem[]): QueueItem[] {
  if (!items.some((i) => i.priority)) return items;
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (b.item.priority ?? 0) - (a.item.priority ?? 0) || a.index - b.index)
    .map((x) => x.item);
}

/**
 * 共有に「先に落とす」を付ける・外す（items をその場で書き換える）。
 * 付けるときは、今ある順位のどれよりも高くする（後から付けた共有ほど先になる）。
 * 終わった件には付けない。書き換えた件数を返す
 */
export function setSharePriority(items: QueueItem[], token: string, on: boolean, now = Date.now()): number {
  const top = items.reduce((m, i) => Math.max(m, i.priority ?? 0), 0) + 1;
  let n = 0;
  for (const item of items) {
    if (item.shareToken !== token) continue;
    if (on && (item.state === 'done' || item.state === 'skipped')) continue;
    if (!on && !item.priority) continue;
    if (on) item.priority = top;
    else delete item.priority;
    item.updatedAt = now;
    n++;
  }
  return n;
}

/**
 * JD2に渡し済み（または渡している最中）の数。これが「JD2に渡しておく数」に届いていたら、
 * 先読みで保存した件はJD2に渡さずに待つ
 */
/**
 * 渡し中のまま止まった件が、JD2 の一覧に jdId のリンクとして入っていたときの書き換え。
 * コピーのある件（保存してから取る件）は、渡した後と同じく削除中にしてコピーを消してから見届ける
 */
export function adoptHanded(item: QueueItem, jdId: string): Partial<QueueItem> {
  return {
    state: item.destFileId ? 'deleting' : 'downloading',
    jdId,
    hash: item.handing?.hash ?? item.hash,
    fileSize: item.handing?.fileSize ?? item.fileSize,
    handing: undefined,
    note: undefined,
    error: undefined,
  };
}

export function handedToJd(items: QueueItem[], sendingNow: number): number {
  return items.filter((i) => i.state === 'downloading' || (i.state === 'deleting' && i.jdId)).length + sendingNow;
}

export interface DriveFile {
  id: string;
  name: string;
  size: number;
  createdAt?: number;
}

/**
 * 保存前になかったファイル（fresh）から、この件のコピーを選ぶ。
 * ほかの件のコピーとして決まったもの（claimed）は選ばない。
 * サイズが合うものを優先し、合うものがなくても同じ名前のものが1つだけならそれを使う。
 */
export function findOwnCopy<T extends DriveFile>(fresh: T[], item: QueueItem, claimed: Set<string>): T | undefined {
  const sameName = fresh
    .filter((f) => String(f.name) === item.name && !claimed.has(String(f.id)))
    .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
  const exact = sameName.filter((f) => item.size === null || Number(f.size) === item.size);
  return exact[0] ?? (sameName.length === 1 ? sameName[0] : undefined);
}

/**
 * 自分のストレージに残ったコピー（片付けの対象）を選ぶ。フォルダと、キューの件のコピーとして決まっているものは除く
 */
export function pickLeftovers<T extends { id: unknown }>(files: T[], claimed: Set<string>, isFolder: (f: T) => boolean): T[] {
  return files.filter((f) => f.id !== undefined && f.id !== null && !isFolder(f) && !claimed.has(String(f.id)));
}

/**
 * アカウントが切り替わったとき、Linkex 側で処理中だった件をどうするか。
 * 前のアカウントのコピーは新しいアカウントでは使えないので、コピーの印を外す。
 * JD2 に渡し済みならダウンロード中に、それ以外は待機中に戻す（試した回数は変えない）
 */
export function resetAfterSwitch(item: QueueItem, now = Date.now()): Pick<QueueItem, 'state'> & Partial<QueueItem> {
  const copy = {
    resetAt: now,
    destFileId: undefined,
    beforeIds: undefined,
    copyUid: undefined,
    requeueAfterDelete: undefined,
    removeAfterDelete: undefined,
  };
  // 「外す」ためにコピーを消そうとしていた件は、取り直さない（待機中に戻すと、外したはずの件をまたダウンロードしてしまう）
  if (item.removeAfterDelete) {
    return { ...copy, state: 'error', error: REMOVE_RELEASED_ERROR, note: undefined };
  }
  if (item.jdId) {
    return {
      ...copy,
      state: 'downloading',
      deleteAttempts: undefined,
      note: 'コピーを削除できませんでした（前のアカウントのストレージに残っています）',
    };
  }
  return { ...copy, state: 'pending', copyStartedAt: undefined, copiedAt: undefined, duplicate: undefined, note: undefined };
}

/**
 * アカウントを切り替える準備中に、コピーありの件を消して待機中に戻すか
 * （転送量が尽きて URL が出ないうえ、前のアカウントのコピーは新しいアカウントでは使えない。保存し直しに転送量は使わない）
 */
export function requeueBeforeSwitch(item: QueueItem, switching: { reason: 'traffic' } | null): boolean {
  return switching !== null && item.state === 'copied';
}

/** 「外す」ためにコピーを消す前に、アカウントが変わってコピーを消せなくなったときのエラー */
export const REMOVE_RELEASED_ERROR =
  'アカウントが変わったため、前のアカウントに残ったコピーは消さずに残しました。もう一度「外す」を押すと一覧から外します';

/** 重複で省く件のメモ（古い版では、保存経由の件の目印にもこの文言を使っていた） */
export const DUPLICATE_NOTE = '同じ中身をダウンロード済み';

/**
 * 自分のストレージのコピーを消し終えた件を、次にどの状態にするか。
 * JD2 に渡し済みならダウンロード中、重複なら省略、アカウント切り替えの片付けなら待機中（試した回数は増やさない）、
 * それ以外（失敗したコピーの片付け）なら保存し直す
 */
export function stateAfterDelete(item: QueueItem, maxAttempts: number): Pick<QueueItem, 'state'> & Partial<QueueItem> {
  if (item.jdId) return { state: 'downloading', note: undefined };
  // note で見分けるのは、古い版で削除中のまま残っている件のため
  if (item.duplicate || item.note === DUPLICATE_NOTE) return { state: 'skipped', duplicate: undefined };
  if (item.requeueAfterDelete) return { state: 'pending', requeueAfterDelete: undefined, note: undefined };
  return { state: item.attempts >= maxAttempts ? 'error' : 'retry', note: undefined };
}

/**
 * 段階を進めているあいだに、ほかの処理（アカウント切り替えの片付け・キューから外す・保存し直し）で
 * 書き換えられていないか。書き換えられていたら、進めた結果を書かない（古い件の続きとして、別のファイルを
 * コピーと決めたり、外した件を JD2 に渡したりしないため）
 */
export function sameStage(snapshot: QueueItem, current: QueueItem | undefined): boolean {
  return (
    current !== undefined &&
    current.state === snapshot.state &&
    current.copyStartedAt === snapshot.copyStartedAt &&
    current.destFileId === snapshot.destFileId
  );
}

/** 保存したアカウントと今のアカウントが違うか（どちらかが分からなければ違うとは決めない） */
export function copyFromOtherAccount(item: QueueItem, currentUid: string | null | undefined): boolean {
  return Boolean(item.copyUid && currentUid && item.copyUid !== currentUid);
}

/** コピーを探してよいか。保存前の一覧がなければ、ルートの全部が新しく見えて利用者のファイルを取り違えるので探さない */
export function canFindCopy(item: QueueItem): boolean {
  return Array.isArray(item.beforeIds);
}

/** ほかの呼び出しは通っているのに、1件だけ一時的な失敗（5xx・時間切れなど）が続いたら、件の失敗に数えるまでの時間 */
export const ITEM_TRANSIENT_LIMIT_MS = 10 * 60_000;

/**
 * 件の一時的な失敗が続いているときの扱い。since はこの件が一時的な失敗を続けている始まり（初めてなら無し）、
 * linkexOkAt は Linkex の呼び出しが最後に通った時刻。
 * その後もほかの呼び出しが通っている（Linkex 全体は動いている）のに limitMs 以上続いたら giveUp
 * （件の失敗として数え、再試行の上限でエラーにする）。全体が応えないときは、全体の一時停止に任せる
 */
export function itemTransientStep(
  since: number | undefined,
  now: number,
  linkexOkAt: number,
  limitMs = ITEM_TRANSIENT_LIMIT_MS,
): { since: number; giveUp: boolean } {
  const start = since ?? now;
  return { since: start, giveUp: linkexOkAt > start && now - start >= limitMs };
}

/**
 * キューが終わったと決めた後、全体の状態に「終わり」を書いてよいか。
 * 決めた時刻（decidedAt）より後に書かれていたら（「開始」が押された・一時停止されたなど）、書かない
 * （書くと「開始」を上書きして止め、追加した件が待機中のまま残る）
 */
export function mayFinish(engine: { paused: boolean; updatedAt: number }, decidedAt: number): boolean {
  return !engine.paused && engine.updatedAt < decidedAt;
}

/** 待ちの件（追加した・再試行にした件）があるか */
export function hasWaiting(items: QueueItem[]): boolean {
  return items.some((i) => WAITING_STATES.includes(i.state));
}

/** 担当が動いている間の周回の間隔（担当が終われば、待たずに次を割り当てる） */
export const LOOP_BUSY_MS = 1_000;
/** ダウンロードを見届けているだけの間の周回の間隔（JD2 の様子を取り込む間隔と同じ） */
export const LOOP_WATCH_MS = 3_000;
/** 転送量・容量の空きを待っているだけの間の周回の間隔の上限 */
export const LOOP_IDLE_MS = 10_000;

/**
 * 指示役が次の周回まで待つ時間。担当が動いていれば短く、待っているだけなら長めにする
 * （毎秒キュー全体を読み直すのは重い）。キューや全体の状態が変われば、待ち時間の途中でも起きる
 */
export function loopWaitMs(s: { working: number; downloading: number; now: number; wakeAt: number[] }): number {
  if (s.working > 0) return LOOP_BUSY_MS;
  if (s.downloading > 0) return LOOP_WATCH_MS;
  // 待っている理由が解ける時刻（転送量・容量の待ちの終わり）が近ければ、そこで起きる
  const soonest = Math.min(LOOP_IDLE_MS, ...s.wakeAt.filter((t) => t > s.now).map((t) => t - s.now));
  return Math.max(LOOP_BUSY_MS, soonest);
}
