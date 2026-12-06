export interface Settings {
  /** JDownloader 2 のローカルAPI（詳細設定の「Deprecated Api」）の接続先 */
  jdUrl: string;
  /** ダウンロード先の基準フォルダ（空ならJD2の既定フォルダ） */
  downloadDir: string;
  /** Linkex APIを呼ぶ間隔（ミリ秒）。一時的な速度制限を避けるため */
  apiIntervalMs: number;
  /** JD2に渡しておく数（URLには期限があるので、JD2の中で長く待たせないよう、渡すのはこの数まで） */
  maxDownloads: number;
  /**
   * JD2に渡した件を「強制ダウンロード開始」にする。JD2の同時ダウンロード数の設定を超えて始まるので、
   * JD2をほかの用途と共用していても、JD2の設定を変えずに「JD2に渡しておく数」まで同時に落とせる
   */
  forceStart: boolean;
  /**
   * Linkex側の処理を同時に進める数。LinkexのAPIを同時に呼ぶ数の上限も兼ねる
   * （保存せずに取るときは、URLの発行を同時に進める数。保存してから取るときは、保存〜削除を同時に進める数）
   */
  parallelItems: number;
  /**
   * 共有のファイルを自分のストレージに保存せず、共有から直接ダウンロードURLを発行してJD2へ渡す。
   * 直接取れなかった件だけ、これまでどおり保存 → URL発行 → 完全削除 で取る
   */
  directDownload: boolean;
  /**
   * JD2の空き待ちのあいだに、先に保存しておく数（先読み）。0 なら空きができてから保存する。
   * 保存してから取る件にだけ使う（「保存せずにダウンロード」がオンのときは 0 として扱う）
   */
  prefetchItems: number;
  /**
   * 自分のストレージ（ルートとゴミ箱）に残ったファイルを、Linkex側で処理中の件がないときに完全削除する。
   * 保存前からあったファイルも消すので、自分のファイルを置いていない人向け
   */
  cleanupLeftovers: boolean;
  /** すべて終わったとき・止まったときにWindowsの通知を出す */
  notifications: boolean;
  /** キューの途中でも、共有1つ分が終わったら通知を出す（notifications がオフなら出さない） */
  notifyEachShare: boolean;
  /**
   * 名前に拡張子が無い（または見慣れない）ファイルは、JD2 に渡す前に先頭の数バイトだけ取って中身の種類を調べ、
   * 拡張子を付けた名前で保存する
   */
  fixExtensions: boolean;
  /**
   * 右クリックメニューから追加したら、すぐ開始する。
   * ポップアップ・専用ページ・共有ページのパネルから追加したときは、それぞれの画面の「追加したら開始する」で決まる
   */
  autoStartOnAdd: boolean;
  /**
   * 転送量が尽きたら、Linkex Web版に覚えさせてある別のアカウントに切り替えて続ける
   * （期限の近いアカウントを先に使い、期限が近いアカウントは使って延ばす）
   */
  switchAccounts: boolean;
  /** 切り替えに使わないアカウントの uid（新しく足したアカウントは使う） */
  accountsDisabled: string[];
  /** 見張っている共有を読み直す間隔（時間） */
  watchIntervalHours: number;
}

export const DEFAULT_SETTINGS: Settings = {
  jdUrl: 'http://127.0.0.1:3128',
  downloadDir: '',
  apiIntervalMs: 300,
  maxDownloads: 3,
  parallelItems: 3,
  forceStart: false,
  prefetchItems: 1,
  directDownload: true,
  cleanupLeftovers: false,
  notifications: true,
  notifyEachShare: true,
  fixExtensions: true,
  autoStartOnAdd: true,
  switchAccounts: true,
  accountsDisabled: [],
  watchIntervalHours: 3,
};

export const SETTINGS_KEY = 'settings';

/** 保存されている設定に初期値を補い、使わなくなった設定を落とす */
export function normalizeSettings(stored: unknown): Settings {
  // 使わなくなった設定は落とす（Motrix版の rpcUrl・rpcSecret、いつも確かめるようにした pauseOnTrafficLimit）
  const {
    rpcUrl: _url,
    rpcSecret: _secret,
    pauseOnTrafficLimit: _pause,
    ...rest
  } = (stored ?? {}) as Partial<Settings> & {
    rpcUrl?: string;
    rpcSecret?: string;
    pauseOnTrafficLimit?: boolean;
  };
  const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS, ...rest };
  // 型の違う値・範囲の外の値は、画面を通さずに入ることがある（古い版で保存した値・別の画面からの書き換えなど）。
  // そのまま使うと、同時に処理する数が NaN になって何も始まらない、といったことが起きるので、ここでそろえる
  for (const [key, def] of Object.entries(DEFAULT_SETTINGS)) {
    const value = merged[key];
    if (typeof def === 'number') merged[key] = clampSetting(key as NumberSettingKey, value);
    else if (Array.isArray(def)) merged[key] = Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [...def];
    else if (typeof value !== typeof def) merged[key] = def;
  }
  return merged as unknown as Settings;
}

export type NumberSettingKey = { [K in keyof Settings]: Settings[K] extends number ? K : never }[keyof Settings];

/** 数の設定の範囲（専用ページの欄と同じ）。小数は切り捨てる */
export const SETTING_RANGES: Record<NumberSettingKey, { min: number; max: number }> = {
  apiIntervalMs: { min: 0, max: Number.MAX_SAFE_INTEGER },
  maxDownloads: { min: 1, max: 16 },
  parallelItems: { min: 1, max: 6 },
  prefetchItems: { min: 0, max: 3 },
  watchIntervalHours: { min: 1, max: 24 },
};

/** 数の設定を範囲に丸める。数として読めなければ初期値 */
export function clampSetting(key: NumberSettingKey, value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS[key];
  const { min, max } = SETTING_RANGES[key];
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
