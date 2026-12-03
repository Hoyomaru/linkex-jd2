/**
 * Linkex API の失敗が「少し待てば直る一時的なもの」かを見分ける。
 * - 429（速度制限）・5xx（サーバー側の一時的な不調）
 * - 応答が返ってこなかった（通信が切れた・時間切れ）。このときは HTTP の状態も応答の中身もない
 * Linkex が中身付きで返したエラー（容量不足など）は一時的とはみなさない
 */
export function isTransientLinkexFailure(f: { error: string; status?: number | null; detail?: unknown }): boolean {
  const status = f.status ?? null;
  if (status === 429 || (status !== null && status >= 500 && status <= 599)) return true;
  if (status !== null || (f.detail !== null && f.detail !== undefined)) return false;
  return /network\s*error|timeout|timed?\s*out|failed to fetch|ECONN|ERR_NETWORK|ERR_INTERNET|aborted/i.test(f.error);
}

/** 失敗した呼び出しを、もう一度呼んでよいか。保存（POST）は二重に保存しないよう、断られたと分かる 429 だけ */
export function mayRetryLinkex(method: 'get' | 'post', f: { error: string; status?: number | null; detail?: unknown }): boolean {
  if (!isTransientLinkexFailure(f)) return false;
  return method === 'get' || f.status === 429;
}

/**
 * URLの発行（file/get）が forbidden で断られたか。Linkex は転送量の上限に達すると、
 * 共有のファイルでも自分のファイルでも URL を出さずにこう返す（運営の方針。ほかの API は上限に関係なく使える）
 */
export function isTrafficRefusal(path: string, f: { error: string; status?: number | null }): boolean {
  return path === '/api/drive/v1/file/get' && (f.status === 403 || /^forbidden$/i.test(f.error.trim()));
}

/** 埋め込みを作り直したため、返事がないまま切れた呼び出しの印（offscreen.ts が返す） */
export const FRAME_RELOADED = 'frame_reloaded';

/**
 * 埋め込みで呼んだ結果が、作り直し（アカウントの切り替えに気づいたとき・止まった埋め込みの作り直しなど）で
 * 切れたものなら、どうするかを返す。切れたのでなければ null（結果をそのまま使う）。
 * - resend: 読み取りなど、もう一度送ってよい呼び出し。作り直した埋め込みで呼び直す
 * - 失敗の結果: 保存（file/copy）など二重にしかねない呼び出し。届いたか分からないので送り直さず、
 *   時間切れと同じ一時的な失敗として返す（件の失敗には数えずに待ち、コピーが出てくるかを確かめる）
 */
export function frameReloadOutcome(
  result: { ok: boolean; error?: string },
  mayResend: boolean,
  path: string,
): 'resend' | { ok: false; error: string } | null {
  if (result.ok || result.error !== FRAME_RELOADED) return null;
  if (mayResend) return 'resend';
  return {
    ok: false,
    error: `timeout: 埋め込みページを作り直したため返事がなく、二重に保存しないよう送り直していません（${path}）`,
  };
}
