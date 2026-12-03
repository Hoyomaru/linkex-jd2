/** 共有をたどって集めたファイル（Linkexのページの中で集め、Service Worker と共有ページのパネルで使う） */
export interface WalkedFile {
  id: string;
  name: string;
  size: number | null;
  hash: string | null;
  /** 共有の中でのフォルダ（上から順） */
  folders: string[];
}

/**
 * 共有を読み切れなかった分（読み取りの上限を超えたフォルダの数）。読み切れたときは付けない。
 * deepFolders: 深さの上限（WALK_MAX_DEPTH 段）を超えて、中を読まなかったフォルダ
 * pagedFolders: ページの上限（WALK_MAX_PAGES ページ）を超えて、続きを読まなかったフォルダ
 */
export interface WalkTruncated {
  deepFolders: number;
  pagedFolders: number;
}

/** 共有をたどる深さの上限（linkex-bridge.ts の中にも同じ値を書いている） */
export const WALK_MAX_DEPTH = 30;
/** 1つのフォルダを読むページ数の上限（linkex-bridge.ts の中にも同じ値を書いている） */
export const WALK_MAX_PAGES = 500;

/** 読み切れなかったことを知らせる文（読み切れていれば null） */
export function truncatedText(t: WalkTruncated | undefined): string | null {
  if (!t || (t.deepFolders <= 0 && t.pagedFolders <= 0)) return null;
  const parts: string[] = [];
  if (t.deepFolders > 0) parts.push(`${WALK_MAX_DEPTH}段より深いフォルダ ${t.deepFolders}個の中`);
  if (t.pagedFolders > 0) parts.push(`${WALK_MAX_PAGES}ページを超えるフォルダ ${t.pagedFolders}個の続き`);
  return `共有が大きすぎるため、一部を読み切れませんでした（${parts.join('・')}は入っていません）`;
}

/** 共有を読んでいる途中の件数。Service Worker が storage に書き、共有ページのパネルが見て表示する（キーは walkKey） */
export const WALK_PROGRESS_KEY = 'walkProgress';

/**
 * 読み込み1つ分の印（共有とその中のフォルダの並び）。途中経過と中止はこの単位で持つ
 * （共有全体とその中のフォルダを同時に読むことがあるので、共有だけで持つと進み具合と中止が混ざる）。
 * linkex-bridge.ts・drive-frame.ts の中では外の関数を使えないので、同じ決まりを中に書いている
 */
export function walkKey(token: string, path: readonly string[] = []): string {
  return [token, ...path].join('\u0000');
}
export interface WalkProgress {
  /** tab: Linkexのタブを用意している / 省略: 読んでいる */
  phase?: 'tab';
  files: number;
  bytes: number;
  folders: number;
  /** Linkexの速度制限（1分600回）に合わせて待っている残りの秒数。0・省略なら待っていない */
  waitSec?: number;
  at: number;
}
