/**
 * Linkex の出どころ（拡張機能が扱うページのホスト）。ページの通信部品を import() で取り出すときは、
 * この出どころのスクリプトだけを使う（ページが読んだほかのホストの資源の URL がたまたま同じ形でも、実行しない）。
 * linkex-bridge.ts の関数はページの中に送って動かすので外の関数を使えず、同じ決まりを中に書いている（テストで同じことを確かめる）
 */
const LINKEX_HOST = /^(www\.)?(linkex\.io|l2e\.click)$/;

/** https の Linkex の出どころの URL か */
export function isLinkexUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && LINKEX_HOST.test(u.hostname);
  } catch {
    return false;
  }
}
