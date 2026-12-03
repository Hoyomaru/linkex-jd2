/**
 * 1件の状態をどう変えるかの決まり（失敗・再試行・一覧から外す）。
 * chrome や Linkex・JD2 には触れず、「今の件と起きたこと」から「書き換える中身」を返すだけにして、テストで確かめる。
 * 実際に書くのは background（engine.ts・index.ts）。
 */
import type { QueueItem } from './queue';
import { canFindCopy, IN_STORAGE_STATES } from './scheduler.ts';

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
