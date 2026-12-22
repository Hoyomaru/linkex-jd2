import type { AccountsSnapshot } from '../shared/accounts';
import type { WalkedFile } from '../shared/walk';

/**
 * Linkex Web版のページ内（MAIN world）で実行される関数。
 * chrome.scripting.executeScript で文字列化して送られるため、
 * この関数の外にある変数や関数は一切参照してはいけない。
 *
 * Web版ドライブ本体（/drive/assets/js/index-<hash>.js）を import() すると、
 * ページが使っているのと同じモジュールの実体が返る。その中から
 * get / post / instance を持つ「通信用の部品」を形で探して使う。
 * こうするとページと同じ署名・ログイン情報が自動で付く。
 */
export interface BridgeRequest {
  method: 'get' | 'post';
  path: string;
  params?: unknown;
  data?: unknown;
}

export type BridgeResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      error: string;
      detail?: unknown;
      status?: number | null;
      /** 429 のときに Linkex が返した Retry-After（そのままの文字。無ければ null） */
      retryAfter?: string | null;
      authEntries?: [string, string][];
    };

export type WalkResult =
  | {
      ok: true;
      shareName: string;
      files: WalkedFile[];
      requests: number;
      /** 読み取りの上限を超えて、読み切れなかった分（読み切れたときは無し。shared/walk.ts の WalkTruncated） */
      truncated?: { deepFolders: number; pagedFolders: number };
      /**
       * フォルダから読んだときだけ：共有のいちばん上がフォルダ1つだけ（ファイルなし）なら true。
       * 共有名の段を飛ばして保存するかを、共有全体のときと同じにそろえるために使う
       */
      collapseRoot?: boolean;
    }
  | { ok: false; error: string; detail?: unknown };

/**
 * 共有の中身をフォルダごとにたどり、ファイルを全部集める（ページ内で実行）。
 * ページとのやり取りを1回にまとめ、フォルダは数本ずつ並行して読む。
 * path（共有のいちばん上からのフォルダ名の並び）があれば、名前を1段ずつたどってそのフォルダを決め、そこから下だけを読む。
 * linkexBridgeCall と同じく、外の変数や関数を参照してはいけない。
 */
export async function linkexBridgeWalkShare(token: string, concurrency: number, path: string[] = []): Promise<WalkResult> {
  try {
    // ドライブのページでも共有ページでも動く。共有の中身はログインなしで読めるので、
    // 共有ページ（/landing/assets/js/index-*.js）の通信用の部品でもよい
    const w = window as unknown as { __linkexJd2WalkClient?: any };
    if (!w.__linkexJd2WalkClient) {
      const sources = [
        ...Array.from(document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')).map((s) => s.src),
        ...performance.getEntriesByType('resource').map((e) => e.name),
      ];
      // Linkex の出どころのスクリプトだけを使う（shared/linkex-origin.ts と同じ決まり。ここでは外の関数を使えない）
      const fromLinkex = (u: string) => {
        try {
          const url = new URL(u);
          return url.protocol === 'https:' && /^(www\.)?(linkex\.io|l2e\.click)$/.test(url.hostname);
        } catch {
          return false;
        }
      };
      const linkexSources = sources.filter(fromLinkex);
      const src =
        linkexSources.find((s) => /\/drive\/assets\/js\/index-[^/]+\.js(\?.*)?$/.test(s)) ??
        linkexSources.find((s) => /\/landing\/assets\/js\/index-[^/]+\.js(\?.*)?$/.test(s));
      if (!src) return { ok: false, error: 'index_not_found' };
      const mod: Record<string, unknown> = await import(/* @vite-ignore */ src);
      const client = Object.values(mod).find(
        (v: any) =>
          v &&
          typeof v === 'object' &&
          typeof v.get === 'function' &&
          typeof v.post === 'function' &&
          v.instance &&
          typeof v.instance.request === 'function',
      );
      if (!client) return { ok: false, error: 'client_not_found' };
      w.__linkexJd2WalkClient = client;
    }
    const client = w.__linkexJd2WalkClient;
    const config = { skipGlobalMessage: true };
    let requests = 0;

    // 途中経過。Service Worker が少しずつ読みに来て、画面に件数を出す
    const page = window as any;
    page.__linkexJd2WalkProgress ??= {};
    const progressStore = page.__linkexJd2WalkProgress as Record<string, any>;
    const progress = { files: 0, bytes: 0, folders: 0, requests: 0, waitSec: 0, done: false };
    // 共有全体とその中のフォルダは別々に持つ（shared/walk.ts の walkKey と同じ決まり）
    const walkKey = [token, ...path].join('\u0000');
    progressStore[walkKey] = progress;
    // 呼び出し側があきらめて別の場所で読み直したら、ここでの読み込みは止める
    // （止めないと、凍結が解けたときに続きを読み、同じ共有を二重に読んでページが重くなる）
    const startedAt = Date.now();
    page.__linkexJd2WalkCancel ??= {};
    const cancelStore = page.__linkexJd2WalkCancel as Record<string, number>;
    const cancelled = () => (cancelStore[walkKey] ?? 0) > startedAt;

    // すべての通信をまとめて concurrency 本までに抑える
    let running = 0;
    const waiters: (() => void)[] = [];
    const limit = async <T>(fn: () => Promise<T>): Promise<T> => {
      while (running >= concurrency) await new Promise<void>((r) => waiters.push(r));
      running++;
      try {
        return await fn();
      } finally {
        running--;
        waiters.shift()?.();
      }
    };
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // Linkex は「直近1分に600回」を超えると 429 を返し、しばらく共有ページも開けなくなる（2026-11-29 に実測）。
    // 送った時刻を覚えておき、直近1分で枠を使い切りそうなら空くまで待つ。
    // 同じページで並べて読んでいる共有とも、この枠を分け合う（window に置く）
    const RATE_WINDOW_MS = 60_000;
    const RATE_BUDGET = 560; // ほかの呼び出しやページ自身の分に少し残す
    page.__linkexJd2Rate ??= { sent: [] as number[], blockedUntil: 0 };
    const rate = page.__linkexJd2Rate as {
      sent: number[];
      blockedUntil: number;
    };
    const takeSlot = async () => {
      for (;;) {
        if (cancelled()) throw new Error('cancelled');
        const now = Date.now();
        while (rate.sent.length && rate.sent[0] <= now - RATE_WINDOW_MS) rate.sent.shift();
        let until = rate.blockedUntil;
        if (rate.sent.length >= RATE_BUDGET) until = Math.max(until, rate.sent[rate.sent.length - RATE_BUDGET] + RATE_WINDOW_MS);
        if (until <= now) {
          rate.sent.push(now);
          progress.waitSec = 0;
          return;
        }
        progress.waitSec = Math.ceil((until - now) / 1000);
        // 止められたときに気づけるよう、1秒ずつ待つ
        await wait(Math.min(until - now + 20, 1000));
      }
    };

    /**
     * 1回の取得。速度制限（429）は枠が空くまで待ってやり直す（10分続いたらあきらめる）。
     * ほかの一時的な失敗（サーバー側の失敗・通信の失敗）は少し待って2回までやり直す
     */
    const get = (path: string, params: unknown) =>
      limit(async () => {
        let since429 = 0;
        for (let attempt = 0; ; ) {
          await takeSlot();
          try {
            requests++;
            progress.requests = requests;
            const res = await client.get(path, params, config);
            if (res && typeof res === 'object' && 'code' in res && res.code !== 0) {
              throw new Error(`${path}: ${res.message} (code ${res.code})`);
            }
            return res?.data;
          } catch (e: any) {
            // やり直すのは速度制限・サーバー側の失敗・通信の失敗だけ（「見つからない」などはすぐ返す）
            const status = Number(e?.response?.status ?? e?.status ?? e?.code) || 0;
            if (status === 429) {
              // ほかのページや画面の分も数えられているので、枠が空くまで（最長1分）まとめて待つ
              since429 ||= Date.now();
              if (Date.now() - since429 > 10 * 60_000) throw e;
              // Retry-After があればそれに合わせる（15秒〜60秒。shared/linkex-transient.ts の linkexRetryDelay と同じ決まり）
              const h = e?.response?.headers;
              const raw = String(h?.['retry-after'] ?? (typeof h?.get === 'function' ? h.get('retry-after') : '') ?? '').trim();
              const after = /^\d+$/.test(raw) ? Number(raw) * 1000 : Math.max(0, (Date.parse(raw) || 0) - Date.now());
              rate.blockedUntil = Math.max(rate.blockedUntil, Date.now() + Math.min(60_000, Math.max(15_000, after)));
              continue;
            }
            const temporary = status === 0 || status >= 500;
            if (!temporary || attempt >= 2) throw e;
            attempt++;
            await wait(800 * attempt);
          }
        }
      });

    const info = await get('/api/drive/v1/share/get', { share_token: token });
    const shareName = String(info?.share?.name ?? info?.name ?? info?.title ?? token);

    // 1回に500件まで取れる（1000はエラーになる）。回数の枠が限られているので、1回で多く取る
    const PAGE_SIZE = 500;
    type Job = { id?: string; folders: string[]; depth: number };
    const fetchPage = (job: Job, page: number) =>
      get('/api/drive/v1/share/get/content', {
        share_token: token,
        ...(job.id ? { parent_id: job.id } : {}),
        page,
        page_size: PAGE_SIZE,
        need_parents: false,
      });

    // 上限（shared/walk.ts の WALK_MAX_DEPTH・WALK_MAX_PAGES と同じ値）を超えて読まなかった分。黙って捨てず、呼び出し側に知らせる
    const MAX_DEPTH = 30;
    const MAX_PAGES = 500;
    const truncated = { deepFolders: 0, pagedFolders: 0 };

    /** 1ページ分を、そのフォルダのファイルとサブフォルダに分ける */
    const split = (job: Job, data: any) => {
      const list: any[] = Array.isArray(data?.list) ? data.list : [];
      const own: WalkedFile[] = [];
      const subs: Job[] = [];
      for (const item of list) {
        const f = item && typeof item === 'object' && item.file && typeof item.file === 'object' ? item.file : item;
        if (!f?.id) continue;
        const t = String(f.type ?? f.fileType ?? '').toLowerCase();
        const folder = t === 'folder' || t === 'dir' || f.isDir === true || f.isFolder === true;
        if (folder) {
          if (job.depth < MAX_DEPTH)
            subs.push({ id: String(f.id), folders: [...job.folders, String(f.name ?? '')], depth: job.depth + 1 });
          else truncated.deepFolders++;
        } else {
          // 一覧の size は実際の中身とずれていることがある。サムネイルのURL（…/<md5>/<実サイズ>）に
          // 本当のサイズと中身のハッシュが入っているので、取れればそちらを使う
          const pool = /\/pool\/pub\/(?:[0-9a-f]{2}\/){3}([0-9a-f]{32})\/(\d+)/.exec(String(f.cover ?? ''));
          const size = pool ? Number(pool[2]) : Number(f.size);
          const hash = f.hash?.vgroup ?? f.vgroup ?? (pool ? `${pool[1]}_${pool[2]}` : null);
          own.push({
            id: String(f.id),
            name: String(f.name ?? f.id),
            size: Number.isFinite(size) ? size : null,
            hash: hash ? String(hash) : null,
            folders: job.folders,
          });
          progress.files++;
          if (Number.isFinite(size)) progress.bytes += size;
        }
      }
      return { own, subs, count: list.length };
    };

    /**
     * フォルダを読む。2ページ目以降は総ページ数が分かれば並行して読み、
     * サブフォルダも並行して読む。結果は共有の中の並びどおりにそろえて返す。
     */
    const walk = async (job: Job): Promise<WalkedFile[]> => {
      progress.folders++;
      const first = await fetchPage(job, 1);
      const pages = [split(job, first)];
      const pg = first?.pagination;
      // 総ページ数の見込み。分かれば2ページ目以降をまとめて並行に読む
      const guess = Math.min(
        MAX_PAGES,
        Number(pg?.totalPages) || (Number(pg?.total) ? Math.ceil(Number(pg.total) / PAGE_SIZE) : 1),
      );
      let lastData = first;
      if (guess > 1) {
        const rest = await Promise.all(Array.from({ length: guess - 1 }, (_, i) => fetchPage(job, i + 2)));
        for (const data of rest) pages.push(split(job, data));
        lastData = rest[rest.length - 1];
      }
      // 見込みが外れていても取りこぼさないよう、次があるあいだは1ページずつ続ける
      const hasMore = () => {
        const last = pages[pages.length - 1];
        return (lastData?.pagination?.hasNext ?? last.count >= PAGE_SIZE) && last.count > 0;
      };
      for (let page = pages.length + 1; page <= MAX_PAGES; page++) {
        if (!hasMore()) break;
        lastData = await fetchPage(job, page);
        pages.push(split(job, lastData));
      }
      if (pages.length >= MAX_PAGES && hasMore()) truncated.pagedFolders++;
      const subs = pages.flatMap((p) => p.subs);
      const children = await Promise.all(subs.map(walk));
      return [...pages.flatMap((p) => p.own), ...children.flat()];
    };

    /** フォルダの中を全ページ読み、その直下の項目を返す（名前をたどるため） */
    const listAll = async (id: string | undefined): Promise<any[]> => {
      const items: any[] = [];
      for (let page = 1; page <= 500; page++) {
        const data = await fetchPage({ id, folders: [], depth: 0 }, page);
        const list: any[] = Array.isArray(data?.list) ? data.list : [];
        items.push(
          ...list.map((item) =>
            item && typeof item === 'object' && item.file && typeof item.file === 'object' ? item.file : item,
          ),
        );
        const hasNext = data?.pagination?.hasNext ?? list.length >= PAGE_SIZE;
        if (!hasNext || list.length === 0) break;
      }
      return items;
    };
    const isFolder = (f: any) => {
      const t = String(f?.type ?? f?.fileType ?? '').toLowerCase();
      return t === 'folder' || t === 'dir' || f?.isDir === true || f?.isFolder === true;
    };

    // path があれば、いちばん上から名前を1段ずつたどる。同じ段に同じ名前が2つ以上あれば決められないので失敗にする
    let start: Job = { folders: [], depth: 0 };
    let collapseRoot: boolean | undefined;
    if (path.length > 0) {
      let id: string | undefined;
      for (let i = 0; i < path.length; i++) {
        const items = await listAll(id);
        if (i === 0) collapseRoot = items.length === 1 && isFolder(items[0]);
        const hits = items.filter((f) => f?.id && isFolder(f) && String(f.name ?? '').trim() === path[i]);
        if (hits.length === 0) return { ok: false, error: 'folder_not_found' };
        if (hits.length > 1) return { ok: false, error: 'folder_ambiguous' };
        id = String(hits[0].id);
      }
      // 保存先は共有全体のときと同じにするため、フォルダの並びは共有のいちばん上から持つ
      start = { id, folders: path, depth: path.length };
    }

    let files: WalkedFile[];
    try {
      // 読んでいるあいだは Web Lock を持ち、裏に回っても Edge に凍結されないようにする（読み終えたら返す）
      const run = walk(start);
      if (navigator.locks)
        void navigator.locks.request(`linkex-jd2-walk-${token}-${startedAt}`, () => run.catch(() => undefined));
      files = await run;
    } finally {
      progress.done = true;
    }

    return {
      ok: true,
      shareName,
      files,
      requests,
      ...(truncated.deepFolders || truncated.pagedFolders ? { truncated } : {}),
      ...(collapseRoot === undefined ? {} : { collapseRoot }),
    };
  } catch (e: any) {
    let detail: unknown = null;
    try {
      detail = JSON.parse(JSON.stringify(e?.data ?? e?.response?.data ?? null));
    } catch {
      detail = null;
    }
    return { ok: false, error: String(e?.message ?? e), detail };
  }
}

/**
 * linkexBridgeWalkShare で読んでいる最中の共有（path があればその中のフォルダ）を止める。
 * ページ内で実行するので、外の変数を参照してはいけない（キーは shared/walk.ts の walkKey と同じ決まり）
 */
export function linkexBridgeCancelWalk(token: string, path: string[] = []): void {
  const page = window as any;
  page.__linkexJd2WalkCancel ??= {};
  page.__linkexJd2WalkCancel[[token, ...path].join('\u0000')] = Date.now();
}

export async function linkexBridgeCall(req: BridgeRequest): Promise<BridgeResult> {
  const toPlain = (value: unknown): unknown => {
    try {
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    } catch {
      return String(value);
    }
  };

  try {
    const w = window as unknown as { __linkexJd2Client?: any; __linkexJd2KeepAlive?: boolean };
    // Edge（Chromium）は裏に回ったタブを凍結するが、Web Lock を持っているページは凍結しない。
    // 鍵を取ったまま返さないことで、処理用のタブが凍結されないようにする（読み込み直すと外れるので、そのたびに取り直す）
    if (!w.__linkexJd2KeepAlive && navigator.locks) {
      w.__linkexJd2KeepAlive = true;
      void navigator.locks.request('linkex-jd2-keep-alive', () => new Promise<void>(() => undefined));
    }
    if (!w.__linkexJd2Client) {
      // Linkex の出どころのスクリプトだけを使う（shared/linkex-origin.ts と同じ決まり。ここでは外の関数を使えない）
      const fromLinkex = (u: string) => {
        try {
          const url = new URL(u);
          return url.protocol === 'https:' && /^(www\.)?(linkex\.io|l2e\.click)$/.test(url.hostname);
        } catch {
          return false;
        }
      };
      const pattern = /\/drive\/assets\/js\/index-[^/]+\.js(\?.*)?$/;
      const fromScripts = Array.from(document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]'))
        .map((s) => s.src)
        .find((src) => fromLinkex(src) && pattern.test(src));
      const fromResources = performance
        .getEntriesByType('resource')
        .map((e) => e.name)
        .find((name) => fromLinkex(name) && pattern.test(name));
      const src = fromScripts ?? fromResources;
      if (!src) return { ok: false, error: 'index_not_found' };

      const mod: Record<string, unknown> = await import(/* @vite-ignore */ src);
      const client = Object.values(mod).find(
        (v: any) =>
          v &&
          typeof v === 'object' &&
          typeof v.get === 'function' &&
          typeof v.post === 'function' &&
          v.instance &&
          typeof v.instance.request === 'function',
      );
      if (!client) return { ok: false, error: 'client_not_found' };
      w.__linkexJd2Client = client;
      // 応答がないときに「通信が返ってきたか」を調べられるよう、通信の記録を多めに残す（初期値は250件）
      performance.setResourceTimingBufferSize(5000);
    }

    const client = w.__linkexJd2Client;
    // 画面にエラー表示を出さないよう skipGlobalMessage を付ける
    const config = { skipGlobalMessage: true };
    const res =
      req.method === 'get' ? await client.get(req.path, req.params, config) : await client.post(req.path, req.data, config);
    return { ok: true, data: toPlain(res) };
  } catch (e: any) {
    // 失敗の理由がログイン切れかを見分けるため、ログイン情報の入れ物を拾う（判定は Service Worker 側）。
    // 判定に要るのは「トークンが空でないか」だけなので、値はすべて伏せ、形（キーの並び）と空かどうかだけを返す
    // （トークンの名前の付け方が変わっても、メールなどのプロフィールも、ページの外に出さない）
    const scrub = (v: unknown, depth: number): unknown => {
      if (typeof v === 'string') return v ? 'x' : '';
      if (!v || typeof v !== 'object' || depth > 8) return null;
      if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, depth + 1)]));
    };
    const authEntries: [string, string][] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i) ?? '';
        if (!/credential|user_cache/i.test(key)) continue;
        let value = '';
        try {
          value = JSON.stringify(scrub(JSON.parse(localStorage.getItem(key) ?? ''), 0));
        } catch {
          // 読めない形は空にする（中身を出さない。判定では「分からない」になる）
        }
        authEntries.push([key, value]);
      }
    } catch {
      // 読めなければ「分からない」扱いになる
    }
    return {
      ok: false,
      error: String(e?.message ?? e),
      detail: toPlain(e?.data ?? e?.response?.data ?? null),
      status: Number(e?.response?.status ?? e?.status) || null,
      retryAfter: (() => {
        const h = e?.response?.headers;
        const v = h?.['retry-after'] ?? (typeof h?.get === 'function' ? h.get('retry-after') : null);
        return v === undefined || v === null ? null : String(v);
      })(),
      authEntries,
    };
  }
}

/**
 * Web版に覚えさせてあるアカウントの一覧を読む（ページ内で実行）。トークンの中身は返さない。
 * linkexBridgeCall と同じく、外の変数や関数を参照してはいけない。
 * 一覧が無い・読めなければ null
 */
export function linkexReadAccounts(now: number = Date.now()): AccountsSnapshot | null {
  /** Web版の REFRESH_TOKEN_MEMORY_MS（shared/accounts.ts と同じ値） */
  const MEMORY_MS = 480 * 60 * 60 * 1000;
  let root: any;
  try {
    const raw = localStorage.getItem('linkex_user_cache_v1');
    if (raw === null) return null;
    root = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!root || typeof root !== 'object') return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const users = root.users && typeof root.users === 'object' ? root.users : {};
  // Web版の「アカウントを切り替え」（listSwitchableAccounts）と同じく、ログイン情報の無いもの（「編集 → ⊖」で外されたもの）と
  // 期限切れのもの（Web版が次に一覧を開いたときに消す）は出さない
  const removed: string[] = [];
  const all = Object.entries(users).map(([uid, value]) => {
    const u: any = value && typeof value === 'object' ? value : {};
    const profile = u.profile && typeof u.profile === 'object' ? u.profile : {};
    const cred = u.credentials && typeof u.credentials === 'object' ? u.credentials : {};
    const meta = u._meta && typeof u._meta === 'object' ? u._meta : {};
    const space = u['system.storageSpace'];
    const email = str(profile.email).trim();
    // Web版（credentialStamp）と同じ。時刻が無ければ期限なし（0）、あっても数値でなければ期限切れ扱い（-1）
    const stamp = typeof cred.refreshTokenUpdatedAt === 'number' ? cred.refreshTokenUpdatedAt : (meta.updatedAt ?? 0);
    return {
      uid,
      name: str(profile.nickname).trim() || email || uid,
      email,
      status: u.sessionStatus === 'online' || u.sessionStatus === 'logged_out' ? u.sessionStatus : null,
      stampAt: typeof stamp === 'number' && Number.isFinite(stamp) ? stamp : -1,
      hasSecret:
        (typeof cred.token === 'string' && cred.token !== '') ||
        (typeof cred.refreshToken === 'string' && cred.refreshToken !== ''),
      cachedTraffic:
        space && typeof space === 'object' && space.totalTraffic != null
          ? { used: num(space.usedTraffic), total: num(space.totalTraffic) }
          : null,
    } as AccountsSnapshot['accounts'][number];
  });
  const accounts = all.filter((a) => {
    if (!a.hasSecret) {
      removed.push(a.uid);
      return false;
    }
    return a.stampAt === 0 || (a.stampAt > 0 && now - a.stampAt <= MEMORY_MS);
  });
  return { currentUid: typeof root.currentUid === 'string' ? root.currentUid : null, accounts, removed };
}

/**
 * Web版の「アカウントを切り替え」（setActiveCachedUser と switchToCachedAccount）と同じ書き換えをして、
 * ほかのタブに知らせる（ページ内で実行）。外の変数や関数を参照してはいけない。
 * 切り替え先が無い・期限切れ・ログイン情報が無いときは、何も書き換えずに断る
 */
/** linkexImportAccounts の結果 */
export interface ImportAccountsResult {
  ok: boolean;
  added: number;
  /** 期限切れ・Web版で外されていたので、新しいログイン情報で入れ直した数 */
  renewed: number;
  skipped: { uid: string; reason: string }[];
  error?: string;
}

/**
 * CSVから読んだアカウントを Web版の保存場所に足す（ページ内で実行。外の変数を参照してはいけない）。
 * すでにあって期限内のもの・今使っているものは触らない。期限切れのものと、Web版で外したもの（ログイン情報が無い）は入れ直す
 */
export function linkexImportAccounts(
  entries: { uid: string; email: string; token: string; refreshToken: string; stampAt: number }[],
  now: number,
): ImportAccountsResult {
  const KEY = 'linkex_user_cache_v1';
  /** Web版の REFRESH_TOKEN_MEMORY_MS（shared/accounts.ts と同じ値） */
  const MEMORY_MS = 480 * 60 * 60 * 1000;
  const result: ImportAccountsResult = { ok: true, added: 0, renewed: 0, skipped: [] };
  let root: any;
  try {
    const raw = localStorage.getItem(KEY);
    root = raw === null ? {} : JSON.parse(raw);
  } catch {
    return { ...result, ok: false, error: 'Linkexの保存場所が読めませんでした' };
  }
  if (!root || typeof root !== 'object') return { ...result, ok: false, error: 'Linkexの保存場所が読めませんでした' };
  const users: Record<string, any> = { ...(root.users && typeof root.users === 'object' ? root.users : {}) };
  for (const e of entries) {
    const old = users[e.uid] && typeof users[e.uid] === 'object' ? users[e.uid] : null;
    if (e.uid === root.currentUid) {
      result.skipped.push({ uid: e.uid, reason: '今使っているアカウントです' });
      continue;
    }
    if (old) {
      const cred = old.credentials && typeof old.credentials === 'object' ? old.credentials : {};
      const hasSecret = !!cred.token || !!cred.refreshToken;
      const stamp = typeof cred.refreshTokenUpdatedAt === 'number' ? cred.refreshTokenUpdatedAt : (old._meta?.updatedAt ?? 0);
      const fresh = typeof stamp === 'number' && Number.isFinite(stamp) && (stamp === 0 || now - stamp <= MEMORY_MS);
      if (hasSecret && fresh) {
        result.skipped.push({ uid: e.uid, reason: 'すでにあります' });
        continue;
      }
    }
    const meta = old?._meta && typeof old._meta === 'object' ? old._meta : {};
    const profile = old?.profile && typeof old.profile === 'object' ? old.profile : {};
    users[e.uid] = {
      ...(old ?? {}),
      profile: { nickname: '', ...profile, uid: e.uid, email: profile.email || e.email || undefined },
      credentials: {
        ...(e.token ? { token: e.token } : {}),
        refreshToken: e.refreshToken,
        refreshTokenUpdatedAt: e.stampAt,
      },
      sessionStatus: 'logged_out',
      _meta: { ...meta, addedAt: now, updatedAt: now, version: meta.version ?? 1 },
    };
    if (old) result.renewed++;
    else result.added++;
  }
  if (result.added + result.renewed > 0) localStorage.setItem(KEY, JSON.stringify({ ...root, users }));
  return result;
}

export function linkexSwitchAccount(
  toUid: string,
  now: number,
): { ok: true; fromUid: string | null } | { ok: false; error: 'not_found' | 'expired' | 'no_secret' | 'unreadable' } {
  const KEY = 'linkex_user_cache_v1';
  /** Web版の REFRESH_TOKEN_MEMORY_MS（shared/accounts.ts と同じ値） */
  const MEMORY_MS = 480 * 60 * 60 * 1000;
  let root: any;
  try {
    root = JSON.parse(localStorage.getItem(KEY) ?? '');
  } catch {
    return { ok: false, error: 'unreadable' };
  }
  if (!root || typeof root !== 'object') return { ok: false, error: 'unreadable' };
  const users: Record<string, any> = root.users && typeof root.users === 'object' ? root.users : {};
  const target = users[toUid];
  if (!target || typeof target !== 'object') return { ok: false, error: 'not_found' };
  const cred = target.credentials && typeof target.credentials === 'object' ? target.credentials : {};
  if (!cred.token && !cred.refreshToken) return { ok: false, error: 'no_secret' };
  // Web版の isRememberedAccountFresh と同じ。時刻が無ければ期限なし、数値でなければ期限切れ
  const stamp = typeof cred.refreshTokenUpdatedAt === 'number' ? cred.refreshTokenUpdatedAt : (target._meta?.updatedAt ?? 0);
  if (typeof stamp !== 'number' || !Number.isFinite(stamp) || (stamp !== 0 && now - stamp > MEMORY_MS)) {
    return { ok: false, error: 'expired' };
  }

  const fromUid = typeof root.currentUid === 'string' ? root.currentUid : null;
  const next: Record<string, any> = {};
  for (const [uid, u] of Object.entries(users)) {
    if (uid === toUid) {
      const meta = u._meta && typeof u._meta === 'object' ? u._meta : {};
      next[uid] = { ...u, sessionStatus: 'online', _meta: { ...meta, updatedAt: now, version: meta.version ?? 1 } };
    } else if (u && typeof u === 'object' && u.sessionStatus !== 'logged_out') {
      next[uid] = { ...u, sessionStatus: 'logged_out' };
    } else {
      next[uid] = u;
    }
  }
  localStorage.setItem(KEY, JSON.stringify({ ...root, currentUid: toUid, users: next }));
  try {
    const channel = new BroadcastChannel('linkex-auth');
    channel.postMessage({ type: 'ACCOUNT_SWITCHED', fromUid, toUid, at: now, reason: 'manual-switch' });
    channel.close();
  } catch {
    // 知らせが送れなくても、ほかのタブは localStorage の変化で気づく
  }
  return { ok: true, fromUid };
}
