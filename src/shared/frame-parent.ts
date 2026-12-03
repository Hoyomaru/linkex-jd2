/**
 * 裏の埋め込みページ（Linkex のドライブ）の親が、この拡張機能のページかを確かめる。
 * 頼みを受けるスクリプト（content/drive-frame.ts）は MAIN world で動き、自分の拡張機能の ID を知れない。
 * そこで ID を知れる ISOLATED world のスクリプト（content/drive-frame-id.ts）が、親がこの拡張機能のときだけ
 * html 要素に ID を書いておき、MAIN world 側はそれと親の出どころを照らし合わせる。
 * （出どころが chrome-extension:// かだけを見ると、ドライブを埋め込んだほかの拡張機能からも、
 * ログイン付きの API を呼ばれてしまう）
 */
export const PARENT_ID_ATTR = 'data-linkex-jd2-parent';

/** 親の出どころが、ownId の拡張機能のページか（ownId が分からなければ false） */
export function isOwnExtensionParent(parentOrigin: string, ownId: string | null | undefined): boolean {
  return Boolean(ownId) && parentOrigin === `chrome-extension://${ownId}`;
}
