/** 共有をたどって集めたファイル（Linkexのページの中で集め、Service Worker と共有ページのパネルで使う） */
export interface WalkedFile {
  id: string;
  name: string;
  size: number | null;
  hash: string | null;
  /** 共有の中でのフォルダ（上から順） */
  folders: string[];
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
