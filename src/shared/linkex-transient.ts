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

/** Retry-After の値（秒数か HTTP の日付）を、今から待つミリ秒にする。読めなければ null */
export function parseRetryAfter(value: unknown, now: number): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value * 1000 : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** 一時的な失敗（429 以外）の呼び直しまでの待ち。この回数だけ呼び直す */
const RETRY_DELAYS_MS = [1_000, 3_000];
/**
 * 429 の後に待つ最短の時間。Linkex の枠は「直近1分に600回」なので、1〜3秒では空かず、
 * 呼び直すほど枠を使ってしまう（共有の読み取りが 429 の後に待つ時間と同じ）
 */
const RATE_LIMIT_WAIT_MS = 15_000;
/** Retry-After が長すぎても、これより長くは待たない（その後は件の一時的な失敗として扱われる） */
const RATE_LIMIT_WAIT_MAX_MS = 60_000;

/**
 * attempt 回目（0 から）の呼び直しの前に待つミリ秒。呼び直さないなら null。
 * 429 は Retry-After があればそれに合わせ、15秒〜60秒の範囲で待つ
 */
export function linkexRetryDelay(
  method: 'get' | 'post',
  f: { error: string; status?: number | null; detail?: unknown; retryAfterMs?: number | null },
  attempt: number,
): number | null {
  if (attempt >= RETRY_DELAYS_MS.length || !mayRetryLinkex(method, f)) return null;
  if (f.status === 429) return Math.min(RATE_LIMIT_WAIT_MAX_MS, Math.max(RATE_LIMIT_WAIT_MS, f.retryAfterMs ?? 0));
  return RETRY_DELAYS_MS[attempt];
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
