/**
 * 偽の JD2。リンクグラバーとダウンロード一覧をメモリに持ち、拡張機能が使うローカル API に本物と同じ形で答える。
 * 通信のしかたには関わらない（結合テストは fetch の偽物から、E2E は本物の HTTP サーバーから呼ぶ）
 */
export interface FakeLink {
  uuid: number;
  url: string;
  name: string;
  /** 保存先のフォルダ */
  dir: string;
  jobId: number;
  bytesLoaded: number;
  bytesTotal: number;
  speed: number;
  finished: boolean;
  running: boolean;
  enabled: boolean;
  skipped: boolean;
  status: string;
  statusIconKey?: string;
}

export interface FakeJdReply {
  status: number;
  body: any;
}

export function createFakeJd2() {
  let nextId = 1;
  const pick = (links: FakeLink[], ids: unknown) => links.filter((l) => (ids as number[]).includes(l.uuid));
  const drop = (links: FakeLink[], ids: unknown) => links.filter((l) => !(ids as number[]).includes(l.uuid));

  const jd = {
    /** false なら、つながらない */
    online: true,
    grabbed: [] as FakeLink[],
    downloads: [] as FakeLink[],
    /** 呼ばれたパス（前後の / なし） */
    calls: [] as string[],
    /** ダウンロード一覧に移した回数（同じファイルを二重に渡していないかを見る） */
    handed: [] as { url: string; name: string }[],

    count: (path: string): number => jd.calls.filter((p) => p === path).length,

    /** ダウンロードを終わらせる。loaded を小さくすると、途中で切れたまま完了にした形になる */
    finish(link: FakeLink, loaded = link.bytesTotal): void {
      Object.assign(link, { bytesLoaded: loaded, bytesTotal: loaded, speed: 0, finished: true, running: false });
      link.statusIconKey = 'true';
    },
    finishAll(): void {
      for (const link of jd.downloads) if (!link.finished) jd.finish(link);
    },

    handle(path: string, params: any[]): FakeJdReply {
      jd.calls.push(path);
      const data = answer(path, params);
      return data === undefined
        ? { status: 404, body: { type: 'API_COMMAND_NOT_FOUND' } }
        : { status: 200, body: { data: structuredClone(data) } };
    },
  };

  function answer(path: string, params: any[]): unknown {
    switch (path) {
      case 'jd/version':
        return 48637;
      case 'config/get':
        return params[2] === 'DefaultDownloadFolder' ? 'C:\\Downloads' : null;
      case 'linkgrabberv2/addLinks': {
        const url = String(params[0].links);
        const jobId = nextId++;
        const total = Number(new URL(url.replace(/^directhttp:\/\//, '')).pathname.split('/').pop()) || 0;
        // 本物と同じく、リンクグラバーにある URL は重複として捨てる
        if (!jd.grabbed.some((l) => l.url === url)) {
          jd.grabbed.push({
            uuid: nextId++,
            url,
            name: 'unnamed',
            dir: String(params[0].destinationFolder),
            jobId,
            bytesLoaded: 0,
            bytesTotal: total,
            speed: 0,
            finished: false,
            running: false,
            enabled: true,
            skipped: false,
            status: '',
          });
        }
        return { id: jobId };
      }
      case 'linkgrabberv2/queryLinks': {
        const jobs = params[0].jobUUIDs as number[] | undefined;
        return jobs ? jd.grabbed.filter((l) => jobs.includes(l.jobId)) : jd.grabbed;
      }
      case 'linkgrabberv2/queryLinkCrawlerJobs':
        return [];
      case 'linkgrabberv2/renameLink':
        for (const link of pick(jd.grabbed, [params[0]])) link.name = String(params[1]);
        return null;
      case 'linkgrabberv2/moveToDownloadlist':
        for (const link of pick(jd.grabbed, params[0])) {
          jd.downloads.push(Object.assign(link, { running: true, speed: 1_000 }));
          jd.handed.push({ url: link.url, name: link.name });
        }
        jd.grabbed = drop(jd.grabbed, params[0]);
        return null;
      case 'linkgrabberv2/removeLinks':
        jd.grabbed = drop(jd.grabbed, params[0]);
        return null;
      case 'downloadsV2/queryLinks':
        return jd.downloads;
      case 'downloadsV2/cleanup':
        jd.downloads = drop(jd.downloads, params[0]);
        return null;
      case 'downloadsV2/setEnabled':
        for (const link of pick(jd.downloads, params[1])) link.enabled = Boolean(params[0]);
        return null;
      case 'downloadsV2/forceDownload':
        return null;
      case 'downloadcontroller/start':
        return true;
      case 'downloadcontroller/getSpeedInBps':
        return jd.downloads.reduce((n, l) => n + l.speed, 0);
      default:
        return undefined;
    }
  }

  return jd;
}

export type FakeJd2 = ReturnType<typeof createFakeJd2>;

/** `?a&b` の形で渡された引数（それぞれ JSON を URL エンコードしたもの）を読む */
export function parseJdUrl(url: URL): { path: string; params: any[] } {
  const params = url.search
    .slice(1)
    .split('&')
    .filter(Boolean)
    .map((p) => JSON.parse(decodeURIComponent(p)));
  return { path: url.pathname.slice(1), params };
}
