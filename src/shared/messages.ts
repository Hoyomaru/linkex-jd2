import type { AccountRecords, AccountsSnapshot, AccountWarning } from './accounts';
import type { ImportAccount } from './account-import';
import type { ImportAccountsResult } from '../background/linkex-bridge';
import { describeError, errorText } from './error-text';
import type { HashRecords } from './records-io';
import type { Settings } from './settings';
import type { WatchMode } from './share-watch';
import type { WalkedFile, WalkTruncated } from './walk';

/** 画面（専用ページ・ポップアップ・共有ページのパネル）から Service Worker へ送るメッセージ */
export type Request =
  /** noNewTab: 表示のための呼び出し。埋め込みが使えなくても、固定タブを新しく開かない */
  | { type: 'linkex.call'; method: 'get' | 'post'; path: string; params?: unknown; data?: unknown; noNewTab?: boolean }
  | { type: 'linkex.openTab' }
  | { type: 'jd.info' }
  | { type: 'jd.add'; url: string; dir?: string; out?: string }
  | { type: 'jd.active' }
  | { type: 'cdn.probe'; url: string }
  | { type: 'queue.add'; text: string }
  /** path: 共有のいちばん上からのフォルダ名の並び。あればそのフォルダから下だけを読む */
  | { type: 'share.walk'; token: string; path?: string[] }
  | {
      type: 'queue.addFiles';
      token: string;
      shareName: string;
      files: WalkedFile[];
      /** 共有全体が1つのフォルダの下にあるなら true（共有名の段を飛ばして保存する） */
      collapseRoot?: boolean;
    }
  | { type: 'dashboard.open'; tab?: string }
  | { type: 'events.clear' }
  | { type: 'hashes.clear' }
  /** ダウンロード済みの記録から、指定した中身だけを消す */
  | { type: 'hashes.remove'; hashes: string[] }
  /** 書き出したファイルから読んだ記録を足す */
  | { type: 'hashes.import'; hashes: HashRecords }
  | { type: 'queue.start' }
  | { type: 'queue.pause' }
  | { type: 'queue.retry'; id: string }
  | { type: 'queue.remove'; id: string }
  | { type: 'queue.removeMany'; ids: string[] }
  | { type: 'queue.retryFailed'; token?: string }
  /** 共有に「先に落とす」を付ける（on: false で外す） */
  | { type: 'queue.prioritize'; token: string; on: boolean }
  | { type: 'queue.clearFinished' }
  | { type: 'settings.get' }
  /** Linkex Web版に覚えさせてあるアカウントの一覧と、拡張機能の記録 */
  | { type: 'accounts.list' }
  /** アカウントを切り替えに使うか */
  | { type: 'accounts.setEnabled'; uid: string; on: boolean }
  /** 一覧から消えたアカウントの記録を消す（知らせを出さなくする） */
  | { type: 'accounts.forget'; uid: string }
  /** CSVから読んだアカウントを Linkex Web版の保存場所に足す */
  | { type: 'accounts.import'; accounts: ImportAccount[] }
  /** 今使っていないアカウントの転送量を、切り替えずに確かめる（uid が無ければ全部） */
  | { type: 'accounts.checkTraffic'; uid?: string }
  | { type: 'settings.set'; patch: Partial<Settings> }
  /** 共有（URL かトークン。複数なら空白・改行区切り）を見張りに足す。今の中身を基準にする */
  | { type: 'watch.add'; text: string; mode?: WatchMode }
  | { type: 'watch.remove'; token: string }
  | { type: 'watch.setMode'; token: string; mode: WatchMode }
  /** 今すぐ読み直す（token が無ければ全部） */
  | { type: 'watch.check'; token?: string }
  /** 「知らせるだけ」で見つけた新着をキューに足す */
  | { type: 'watch.addPending'; token: string }
  /** 「知らせるだけ」で見つけた新着を見送る */
  | { type: 'watch.dismiss'; token: string };

/**
 * メッセージごとの応答の中身。Service Worker（background/index.ts の handle）はこれに合わせて返し、
 * 画面は send の戻り値としてこの型で受け取る（呼ぶ側で書き写さない）
 */
export interface ResponseMap {
  /** Linkex の応答そのまま（形は呼ぶ側の linkexApi が決める） */
  'linkex.call': unknown;
  /** Linkex の固定タブのID */
  'linkex.openTab': number;
  'jd.info': JdInfo;
  /** JD2 の一覧でのリンクのID */
  'jd.add': string;
  'jd.active': JdLive;
  'cdn.probe': { status: number; contentRange: string | null };
  'queue.add': EnqueueResult;
  /** collapseRoot: 共有名の段を飛ばして保存するか（queue.addFiles にそのまま渡す） */
  'share.walk': { shareName: string; files: WalkedFile[]; collapseRoot: boolean; truncated?: WalkTruncated };
  'queue.addFiles': AddFilesResult;
  'dashboard.open': true;
  'events.clear': void;
  'hashes.clear': void;
  /** 消した数 */
  'hashes.remove': number;
  /** 新しく増えた数 */
  'hashes.import': number;
  'queue.start': void;
  'queue.pause': void;
  'queue.retry': void;
  /** 外した件数 */
  'queue.remove': number;
  'queue.removeMany': number;
  /** 再試行に戻した件数 */
  'queue.retryFailed': number;
  /** 書き換えた件数 */
  'queue.prioritize': number;
  'queue.clearFinished': void;
  'settings.get': Settings;
  'settings.set': Settings;
  'accounts.list': AccountsView;
  'accounts.setEnabled': void;
  'accounts.forget': void;
  'accounts.import': ImportAccountsResult;
  'accounts.checkTraffic': { checked: number; failed: { uid: string; name: string; reason: string }[] };
  'watch.add': WatchAddResult;
  /** 外したか（もう無ければ false） */
  'watch.remove': boolean;
  'watch.setMode': void;
  'watch.check': WatchCheckResult[];
  'watch.addPending': AddFilesResult;
  'watch.dismiss': void;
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

/** accounts.list の応答 */
export interface AccountsView {
  /** 読めなければ null */
  snapshot: AccountsSnapshot | null;
  records: AccountRecords;
  disabled: string[];
  switchAccounts: boolean;
  warnings: AccountWarning[];
}

export type Response<T = unknown> = { ok: true; data: T } | { ok: false; error: string; detail?: unknown };

/** 画面に返すエラーは、内部の印のままにせず、原因と対処がわかる文にする */
export async function send<R extends Request>(request: R): Promise<Response<ResponseMap[R['type']]>> {
  type T = ResponseMap[R['type']];
  try {
    const res = (await chrome.runtime.sendMessage(request)) as Response<T> | undefined;
    if (!res) return { ok: false, error: describeError('no_response') };
    return res.ok ? res : { ...res, error: describeError(res.error) };
  } catch (e) {
    return { ok: false, error: describeError(errorText(e)) };
  }
}

/** queue.addFiles の応答 */
export interface AddFilesResult {
  added: number;
  /** 追加したファイルの合計バイト数（サイズ不明は0として数える） */
  addedBytes: number;
  alreadyQueued: number;
  /** 中身が同じため入れなかった件数（同じ共有の別の場所・キューにある件・ダウンロード済みと同じ中身） */
  sameContent: number;
}

/** queue.add（共有URLを読んでキューに追加）の応答 */
export interface EnqueueResult extends AddFilesResult {
  /** 共有URLとして読めなかった行 */
  invalid: string[];
  /** 開けなかった共有（error は原因と対処がわかる文） */
  failed: { token: string; error: string }[];
  /** 大きすぎて一部を読み切れなかった共有（読めた分は追加した。text は知らせる文） */
  incomplete: { token: string; text: string }[];
  elapsedMs: number;
}

/** 接続テストで見せる、JD2の同時ダウンロードの設定（読めなかった項目は null） */
export interface JdInfo {
  version: number;
  maxDownloads: number | null;
  perHostEnabled: boolean | null;
  perHost: number | null;
  chunks: number | null;
  /** 「完了したダウンロードを削除」（CleanupAfterDownloadAction。NEVER・CLEANUP_IMMEDIATELY など） */
  cleanup: string | null;
}

/** Linkex APIの共通応答。code 0 が成功 */
export interface LinkexEnvelope<T> {
  code: number;
  message: string;
  data: T;
}

/** jd.active の応答。画面で速度と進み具合を出すのに使う */
export interface JdLive {
  /** JD2全体のダウンロード速度（バイト/秒） */
  downloadSpeed: number;
  /** ダウンロード一覧のうち、この拡張機能が渡して終わっていないリンク */
  active: { jdId: string; totalLength: number; completedLength: number; downloadSpeed: number }[];
}
