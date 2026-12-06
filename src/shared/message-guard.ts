/**
 * メッセージを受ける側の確かめ（Service Worker と裏のページ）。
 * 共有ページ（コンテンツスクリプト）は Linkex のページの中で動くので、そのページが乗っ取られても
 * ログイン付きの任意の呼び出し（linkex.call）や設定の書き換えなどをさせないよう、パネルが使う種類だけを受ける。
 */

/** 共有ページのパネル（src/content/share-page.ts）が送る種類。パネルで新しい種類を使うときはここに足す */
export const CONTENT_SCRIPT_TYPES: ReadonlySet<string> = new Set([
  'dashboard.open',
  'jd.active',
  'queue.add',
  'queue.addFiles',
  'queue.pause',
  'queue.start',
  'share.walk',
  // 見張りに足すだけ（外す・扱いを変えるのは専用ページから）
  'watch.add',
]);

export interface SenderLike {
  id?: string;
  url?: string;
  tab?: unknown;
}

export interface SelfLike {
  /** この拡張機能の ID（chrome.runtime.id） */
  id: string;
  /** この拡張機能のページの出どころ（chrome.runtime.getURL('')） */
  pageOrigin: string;
}

/** 拡張機能のページ（専用ページ・ポップアップなど）からの送信か */
function fromExtensionPage(sender: SenderLike, self: SelfLike): boolean {
  return sender.id === self.id && typeof sender.url === 'string' && sender.url.startsWith(self.pageOrigin);
}

/** Service Worker が受けてよいメッセージか。拡張機能のページからは全部、それ以外（コンテンツスクリプト）からはパネルの種類だけ */
export function messageAllowed(type: unknown, sender: SenderLike, self: SelfLike): boolean {
  if (sender.id !== self.id || typeof type !== 'string') return false;
  return fromExtensionPage(sender, self) || CONTENT_SCRIPT_TYPES.has(type);
}

/**
 * 裏のページ（offscreen.html）が受けてよい送り元か。頼むのは Service Worker だけなので、
 * タブの中・埋め込みの中のコンテンツスクリプト（送り元の URL が拡張機能の外）からは受けない
 */
export function fromExtensionContext(sender: SenderLike, self: SelfLike): boolean {
  if (sender.id !== self.id || sender.tab) return false;
  return sender.url === undefined || sender.url.startsWith(self.pageOrigin);
}

/** ダウンロード URL がまだ使えるかを確かめてよい URL（Linkex の CDN だけ。JD2 のローカル API などには送らない） */
export function isCdnUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'fastspeedcdn.com' || u.hostname.endsWith('.fastspeedcdn.com'));
  } catch {
    return false;
  }
}
