/**
 * 1件の状態をどう変えるかの決まり（失敗・再試行・一覧から外す）。
 * chrome や Linkex・JD2 には触れず、「今の件と起きたこと」から「書き換える中身」を返すだけにして、テストで確かめる。
 * 実際に書くのは background（engine.ts・index.ts）。
 */
import type { QueueItem } from './queue';
import { canFindCopy, IN_STORAGE_STATES, ITEM_TRANSIENT_LIMIT_MS, itemTransientStep } from './scheduler.ts';

/** 失敗した件のコピーを消すときのメモ */
export const FAILED_COPY_NOTE = '失敗したコピーを削除します';
/** 再試行のために、残っていたコピーを消すときのメモ */
export const RETRY_CLEANUP_NOTE = '残っていたコピーを削除してからやり直します';
/** 一覧から外すために、残っていたコピーを消すときのメモ */
export const REMOVE_CLEANUP_NOTE = '残っていたコピーを削除してから一覧から外します';

export interface FailOutcome {
  /** 件に書く中身 */
  patch: Partial<QueueItem>;
  level: 'warn' | 'error';
  /** 処理ログに書く文 */
  log: string;
  /** 書いた後、少し待ってから次に進むか（すぐ同じ失敗を繰り返さないため） */
  pause: boolean;
}

/**
 * 1件の段階が失敗した（件ごとに数える失敗）。
 * - JD2 に渡した後のコピー削除の失敗は、ダウンロードの再試行回数とは別に数え、上限でコピーを残したまま見届けに進む
 *   （同じ回数で数えると、JD2 でのダウンロード中に「エラー」にして見届けなくなる。URL は削除しなくても使える）
 * - 自分のストレージにコピーが残っている件は、消してからやり直す（消すのに何度も失敗したら、印を持ったままエラー）
 * - それ以外は、上限までは再試行待ち、上限でエラー
 */
export function failOutcome(item: QueueItem, message: string, maxAttempts: number, maxDeleteAttempts: number): FailOutcome {
  if (item.state === 'deleting' && item.jdId) {
    const deleteAttempts = (item.deleteAttempts ?? 0) + 1;
    if (deleteAttempts < maxDeleteAttempts) {
      return {
        patch: { deleteAttempts, note: `コピーの削除をやり直します（${message}）` },
        level: 'warn',
        log: `コピーの削除に失敗（やり直します）: ${item.name} — ${message}`,
        pause: true,
      };
    }
    // 自分のコピーとしての印を外し、「残ったファイルを片付ける」がオンなら後でまとめて消せるようにする
    return {
      patch: {
        state: 'downloading',
        destFileId: undefined,
        beforeIds: undefined,
        deleteAttempts: undefined,
        note: 'コピーを削除できませんでした（自分のストレージに残っています）',
      },
      level: 'warn',
      log: `コピーを${maxDeleteAttempts}回削除できなかったため、残したままダウンロードを見届けます: ${item.name} — ${message}`,
      pause: false,
    };
  }
  const attempts = item.attempts + 1;
  const keepForDelete =
    Boolean(item.destFileId) && (item.state === 'copied' || item.state === 'deleting') && attempts < maxAttempts + 2;
  const final = !keepForDelete && attempts >= maxAttempts;
  return {
    patch: {
      attempts,
      error: message,
      state: keepForDelete ? 'deleting' : final ? 'error' : 'retry',
      note: keepForDelete ? FAILED_COPY_NOTE : undefined,
    },
    level: final ? 'error' : 'warn',
    log: `${final ? 'エラー' : '失敗（再試行します）'}: ${item.name} — ${message}`,
    pause: !keepForDelete,
  };
}

/** ほかの件のコピーとして決まっている、自分のストレージのファイルID（exceptId の件は除く） */
export function claimedCopies(items: QueueItem[], exceptId: string): Set<string> {
  return new Set(items.filter((i) => i.id !== exceptId && i.destFileId).map((i) => String(i.destFileId)));
}

/**
 * 件が指しているコピーを、消してよいと確かめられるか。stepDelete の安全確認と同じ決まり
 * （保存前の一覧がない・保存前からあったファイル・ほかの件のコピーと重なるものは消さない）
 */
function copyDeletable(item: QueueItem, claimed: Set<string>): boolean {
  const id = item.destFileId;
  return Boolean(id) && canFindCopy(item) && !(item.beforeIds ?? []).includes(id!) && !claimed.has(id!);
}

/** コピーの印を外す（ファイルは消さずに残す） */
const DROP_COPY: Partial<QueueItem> = {
  destFileId: undefined,
  beforeIds: undefined,
  copyUid: undefined,
  requeueAfterDelete: undefined,
  removeAfterDelete: undefined,
};

/**
 * 失敗・省略した件を、もう一度最初からやり直す書き換え。やり直せない状態なら null。
 * 自分のストレージにコピーを持ったまま止まっている件は、消してから保存し直す（印を外すだけだと、持ち主のないコピーが残る）。
 * 消してよいか確かめられないコピーは、消さずに印だけ外す
 */
export function retryPatch(item: QueueItem, claimed: Set<string>): Partial<QueueItem> | null {
  if (item.state !== 'error' && item.state !== 'skipped') return null;
  // 「重複のため省略」を落とし直す場合は、重複判定を外す
  const force = item.state === 'skipped' || item.force;
  const base: Partial<QueueItem> = {
    state: 'retry',
    attempts: 0,
    error: undefined,
    note: undefined,
    duplicate: undefined,
    deleteAttempts: undefined,
    removeAfterDelete: undefined,
    force,
  };
  if (!item.destFileId) return base;
  if (!copyDeletable(item, claimed)) return { ...base, ...DROP_COPY };
  return {
    ...base,
    state: 'deleting',
    // 消し終えたら待機中に戻す（stateAfterDelete）。JD2 に渡した印が残っていると見届けに進んでしまうので外す
    requeueAfterDelete: true,
    removeAfterDelete: undefined,
    jdId: undefined,
    handing: undefined,
    note: RETRY_CLEANUP_NOTE,
  };
}

export interface RemovePlan {
  /** すぐ一覧から外す件 */
  remove: string[];
  /** コピーを消してから外す件の書き換え */
  patches: Map<string, Partial<QueueItem>>;
}

/**
 * 一覧から外す件を決める。保存〜削除の途中の件は、コピーが残らないよう外さない。
 * 失敗などで自分のストレージにコピーを持ったまま止まっている件は、すぐには外さず、コピーを消してから外す
 */
export function removePlan(items: QueueItem[], ids: Set<string>): RemovePlan {
  const plan: RemovePlan = { remove: [], patches: new Map() };
  for (const item of items) {
    if (!ids.has(item.id) || IN_STORAGE_STATES.includes(item.state)) continue;
    if (item.destFileId && copyDeletable(item, claimedCopies(items, item.id))) {
      plan.patches.set(item.id, {
        state: 'deleting',
        removeAfterDelete: true,
        requeueAfterDelete: undefined,
        jdId: undefined,
        handing: undefined,
        attempts: 0,
        deleteAttempts: undefined,
        error: undefined,
        note: REMOVE_CLEANUP_NOTE,
      });
      continue;
    }
    plan.remove.push(item.id);
  }
  return plan;
}

/**
 * 段階を進めていて起きた失敗の種類（background がエラーの型から決める）。
 * - diskFull: Linkex の容量が足りない / jdDown: JD2 にずっとつながらない
 * - transient: Linkex が一時的に応えない（ネット・速度制限・5xx・時間切れ）/ trafficLimit: 転送量の上限で URL が出ない
 * - stop: 件ごとの失敗ではなく全体を止めて知らせるもの（Linkex のログイン切れ・JD2 に断られた）
 * - other: それ以外（件ごとの失敗）
 */
export type FailureKind = 'diskFull' | 'jdDown' | 'transient' | 'trafficLimit' | 'stop' | 'other';

export type FailureAction =
  | { kind: Exclude<FailureKind, 'other'> }
  /** 切り替えの準備中にコピーが見つからなかった。失敗に数えず、新しいアカウントで取り直す */
  | { kind: 'requeueForSwitch' }
  /** 件ごとの失敗として数える（failOutcome） */
  | { kind: 'fail' };

/** 失敗をどう扱うかを決める。種類の分かる失敗はそれぞれの扱い、分からない失敗は件ごとの失敗 */
export function classifyFailure(kind: FailureKind, item: Pick<QueueItem, 'state'>, switchingForTraffic: boolean): FailureAction {
  if (kind !== 'other') return { kind };
  // 転送量で切り替える前に、保存したコピーが見つからなかった（前のアカウントにコピーが残ることがある）
  if (switchingForTraffic && item.state === 'copying') return { kind: 'requeueForSwitch' };
  return { kind: 'fail' };
}

/** 切り替えの準備中にコピーが見つからなかった件を、待機中に戻す書き換え（試した回数は変えない） */
export function requeueForSwitchPatch(): Partial<QueueItem> {
  return { state: 'pending', beforeIds: undefined, copyStartedAt: undefined, copiedAt: undefined, note: undefined };
}

export interface TransientInput {
  /** この件が一時的な失敗を続けている始まり（初めてなら無し） */
  itemSince?: number;
  now: number;
  /** Linkex の呼び出しが最後に通った時刻 */
  linkexOkAt: number;
  /** Linkex 全体が応えなくなった時刻（応えていれば 0） */
  downSince: number;
  /** Linkex 全体がこの時間応えないままなら、全体を止める */
  downLimitMs: number;
  /** ほかは通っているのに、この件だけこの時間続いたら件の失敗に数える */
  itemLimitMs?: number;
}

export type TransientOutcome =
  /** この件だけ失敗が続いている。件の失敗として数える */
  | { kind: 'giveUp' }
  /** Linkex 全体が長く応えない。全体を止めて知らせる（不調の始まりは 0 に戻す） */
  | { kind: 'stopAll' }
  /** 件ごとの失敗に数えずに待つ。since は件の失敗の始まり、downSince は全体の不調の始まり（startedDown なら今始まった） */
  | { kind: 'wait'; since: number; downSince: number; startedDown: boolean };

/**
 * Linkex が一時的に応えなかったときの扱い。ネットが切れた・Linkex が不調なときは件ごとの失敗に数えずに待ち、
 * 長く続いたら全体を止める。ほかの呼び出しは通っているのにこの件だけ続く（特定のファイルだけ 5xx など）なら、
 * 件の失敗として数える（数えないと、いつまでも終わらない）
 */
export function transientOutcome(input: TransientInput): TransientOutcome {
  const { now, linkexOkAt } = input;
  const step = itemTransientStep(input.itemSince, now, linkexOkAt, input.itemLimitMs ?? ITEM_TRANSIENT_LIMIT_MS);
  if (step.giveUp) return { kind: 'giveUp' };
  // 全体の不調の始まり。前に通った後で失敗したなら、ここから数え直す
  const startedDown = !input.downSince || linkexOkAt > input.downSince;
  const downSince = startedDown ? now : input.downSince;
  if (now - downSince >= input.downLimitMs) return { kind: 'stopAll' };
  return { kind: 'wait', since: step.since, downSince, startedDown };
}

/**
 * 担当が段階を進めている間に、担当の外から件が戻された（切り替えの片付け）・一覧から外されたか。
 * snapshot は担当が段階を始めたときの件、current は書く直前の件。担当自身の書き込みでは変わらない印で見る
 */
export function resetSince(snapshot: QueueItem, current: QueueItem | undefined): boolean {
  return current === undefined || current.resetAt !== snapshot.resetAt;
}

/** JD2 に渡している間に切り替えの片付けで戻されていた件のメモ */
export const HANDED_AFTER_RESET_NOTE = 'アカウントの切り替えと重なりました（JD2に渡したので、そのまま見届けます）';

/**
 * JD2 に渡し終えた件の書き換え。一覧から外されていたら null（書かない）。
 * 段階がそのままなら、保存経由の件はコピーの削除へ、直接の件は見届けへ進める。
 * 渡している間に切り替えの片付けで戻されていたら、JD2 には入っているので見届けへ進める
 * （コピーの印は片付けで外れているので消しに行かない。待機中のままにすると、もう一度 JD2 に渡してしまう）
 */
export function handedPatch(
  snapshot: QueueItem,
  current: QueueItem | undefined,
  handed: { jdId: string; hash: string | null; fileSize: number | undefined },
): Partial<QueueItem> | null {
  if (!current) return null;
  const base = { jdId: handed.jdId, hash: handed.hash, fileSize: handed.fileSize, handing: undefined };
  if (resetSince(snapshot, current)) return { ...base, state: 'downloading', note: HANDED_AFTER_RESET_NOTE };
  if (snapshot.destFileId) return { ...base, state: 'deleting', note: undefined };
  return { ...base, state: 'downloading', note: undefined, error: undefined };
}
