/**
 * 設定の「JD2の接続先」を確かめ、使える形にそろえる。
 * この拡張機能が JD2 を呼べるのは、manifest の host_permissions と、Origin を外す規則（origin-rule.ts）が効く
 * http の 127.0.0.1 / localhost だけなので、それ以外は保存する前に理由を示して断る
 */
export type JdUrlCheck = { ok: true; url: string } | { ok: false; error: string };

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];

export function checkJdUrl(input: string): JdUrlCheck {
  let text = input.trim();
  if (!text) return { ok: false, error: 'JD2の接続先が空です（ふつうは http://127.0.0.1:3128）' };
  // 「127.0.0.1:3128」のように http:// を書き忘れたものは補う
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: `JD2の接続先をURLとして読めません: ${input.trim()}（例: http://127.0.0.1:3128）` };
  }
  if (url.protocol !== 'http:') {
    return {
      ok: false,
      error: `JD2のローカルAPIは http で呼びます（${url.protocol.replace(':', '')} は使えません。例: http://127.0.0.1:3128）`,
    };
  }
  if (!LOCAL_HOSTS.includes(url.hostname)) {
    return {
      ok: false,
      error: `JD2の接続先は、このPCの中（127.0.0.1 か localhost）だけにできます（${url.hostname} は使えません。JD2のローカルAPIはほかのPCからは呼べません）`,
    };
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    return { ok: false, error: `JD2の接続先には、パスや ? 以降を付けません（例: http://127.0.0.1:3128）` };
  }
  if (url.username || url.password) return { ok: false, error: 'JD2の接続先には、ユーザー名やパスワードを付けません' };
  return { ok: true, url: `http://${url.host}` };
}
