/**
 * Linkexの共有ページ（/f/<token>, l2e.click/d/<token>）に「キューに追加」パネルを出す。
 * ページのデザインに影響しないよう、Shadow DOM の中に描く。
 * このファイルは単体のスクリプトとしてビルドする（vite.content.config.ts）。
 */
import { formatBytes } from '../shared/format';
import { ENGINE_KEY, GROUP_OF, HASHES_KEY, QUEUE_KEY, STATE_LABELS, type EngineState, type QueueItem } from '../shared/queue';
import { parseShareToken } from '../shared/share-url';
import { laterCopies, matchesQuery } from '../shared/files';
import { crumbPath } from '../shared/share-crumbs';
import { fileKind, KIND_LABELS, type FileKind } from '../shared/media-type';
import { engineView } from '../ui/live';
import { bytesText, countChips, countText, etaText, leftText, overviewOf, percentHtml, setBar, speedText } from '../ui/summary';
import { send } from '../shared/messages';
import { truncatedText, WALK_PROGRESS_KEY, walkKey, type WalkedFile, type WalkProgress } from '../shared/walk';
import { errorText } from '../shared/error-text';
import { el } from '../ui/dom';
import { normalizeWatches, WATCHES_KEY } from '../shared/share-watch';

const LOGO = `<svg viewBox="0 0 128 128" aria-hidden="true"><defs><linearGradient id="lm-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2ab880"/><stop offset="1" stop-color="#168258"/></linearGradient></defs><rect width="128" height="128" rx="28" fill="url(#lm-g)"/><g fill="#fff"><rect x="54" y="20" width="20" height="46"/><polygon points="30,58 98,58 64,94"/><rect x="28" y="100" width="72" height="12" rx="6"/></g></svg>`;

const ICON_MINUS = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9" /></svg>';
const ICON_PLUS = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg>';

const STYLE = `
:host { all: initial; }
[hidden] { display: none !important; }
* { box-sizing: border-box; }
.panel {
  /* src/ui/style.css の共通の土台と同じ値。変えるときはそろえる */
  --bg: #ffffff; --soft: #eef1f4; --text: #1d2228; --muted: #5d6874; --border: #dde1e6;
  --ok: #276b2b; --ok-soft: #e4f1e5; --warn: #8f5400; --warn-soft: #fcf0da;
  --danger: #c0392b; --danger-soft: #fbe8e6; --info: #1f63a8; --info-soft: #e5eef8;
  --accent: #0b7a5c; --accent-hover: #096a50; --accent-strong: #0a6b51; --accent-soft: #e0f2eb; --on-accent: #ffffff;
  position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
  width: 340px; max-width: calc(100vw - 32px);
  font: 13px/1.5 'Segoe UI', 'Yu Gothic UI', 'Meiryo', system-ui, sans-serif; font-variant-numeric: tabular-nums;
  color: var(--text); background: var(--bg); border: 1px solid var(--border); border-radius: 14px;
  box-shadow: 0 12px 32px rgba(16,24,32,.16), 0 2px 6px rgba(16,24,32,.06); overflow: hidden;
  display: flex; flex-direction: column; max-height: calc(100vh - 32px);
}
@media (prefers-color-scheme: dark) {
  .panel {
    --bg: #1e2227; --soft: #262b31; --text: #e6e9ed; --muted: #9ca6b1; --border: #333a42;
    --ok: #74c47a; --ok-soft: #1c3320; --warn: #e8ad52; --warn-soft: #3a2d16;
    --danger: #f0827a; --danger-soft: #3d2323; --info: #74aef0; --info-soft: #1c2c40;
    --accent: #2fb57f; --accent-hover: #4cc794; --accent-strong: #6fd8aa; --accent-soft: #17362a; --on-accent: #0d1512;
    box-shadow: 0 12px 32px rgba(0,0,0,.5);
  }
}
.head { display: flex; align-items: center; gap: 8px; padding: 10px 10px 10px 12px; border-bottom: 1px solid var(--border); }
.logo { width: 20px; height: 20px; flex: none; display: block; }
.logo svg { width: 100%; height: 100%; display: block; }
.title { font-weight: 700; flex: 1; white-space: nowrap; }
.pill { display: inline-flex; align-items: center; gap: 5px; padding: 1px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; background: var(--soft); color: var(--muted); white-space: nowrap; }
.pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.pill.running { background: var(--info-soft); color: var(--info); }
.pill.waiting { background: var(--warn-soft); color: var(--warn); }
.pill.error { background: var(--danger-soft); color: var(--danger); }
.body { padding: 12px; display: flex; flex-direction: column; gap: 10px; overflow: auto; min-height: 0; }
.body > * { flex-shrink: 0; }

/* 小さくしたとき */
.panel.collapsed { width: auto; border-radius: 999px; }
.panel.collapsed .head { border-bottom: 0; padding: 5px 5px 5px 8px; }
.panel.collapsed .title, .panel.collapsed .pill { display: none; }
.mini { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.mini .ring { width: 16px; height: 16px; border-radius: 50%; background: conic-gradient(var(--accent) var(--p, 0%), var(--border) 0); -webkit-mask: radial-gradient(circle, transparent 4.5px, #000 5px); mask: radial-gradient(circle, transparent 4.5px, #000 5px); }

button {
  font: inherit; font-weight: 600; min-height: 32px; padding: 5px 12px; border-radius: 8px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  border: 1px solid var(--border); background: var(--bg); color: var(--text);
}
button:hover:not(:disabled) { border-color: var(--accent); }
button:disabled { opacity: .5; cursor: default; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
button.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
button.primary:disabled { opacity: 1; background: var(--accent-soft); border-color: transparent; color: var(--accent-strong); }
input[type="checkbox"] { width: 16px; height: 16px; margin: 0; accent-color: var(--accent); }
button.icon { padding: 0; min-height: 0; width: 28px; height: 28px; background: transparent; border-color: transparent; color: var(--muted); border-radius: 6px; }
button.icon svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; }
button.icon:hover:not(:disabled) { background: var(--soft); border-color: var(--border); color: var(--text); }
button.link { border: 0; background: transparent; color: var(--muted); padding: 2px 0; min-height: 28px; font-weight: 500; }
button.link:hover:not(:disabled) { color: var(--text); text-decoration: underline; }
button[data-icon]::before { content: ""; display: inline-block; width: 9px; height: 9px; margin-right: 6px; vertical-align: -0.5px; background: currentColor; }
button[data-icon="play"]::before { clip-path: polygon(10% 0, 100% 50%, 10% 100%); }
button[data-icon="pause"]::before { clip-path: polygon(0 0, 35% 0, 35% 100%, 0 100%, 0 0, 65% 0, 100% 0, 100% 100%, 65% 100%, 65% 0); }

.share { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 10px; background: var(--info-soft); }
.share .label { font-size: 11px; color: var(--muted); font-weight: 600; }
.share .value { font-weight: 700; font-variant-numeric: tabular-nums; }
.actions { display: grid; grid-template-columns: 1.4fr 1fr; gap: 6px; }
.folder { display: grid; gap: 6px; }
.folder[hidden] { display: none; }
.folder-line .value { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.check { display: flex; align-items: center; gap: 6px; color: var(--muted); cursor: pointer; font-size: 12px; }
.status { color: var(--muted); white-space: pre-wrap; font-size: 12px; }
.status:empty { display: none; }
.status.ok { color: var(--ok); }
.status.ng { color: var(--danger); }

/* このリンクの進み具合 */
.progress { padding: 10px; background: var(--soft); border-radius: 10px; }
.p-top { display: flex; align-items: flex-end; justify-content: space-between; gap: 8px; }
.p-pct { font-size: 26px; font-weight: 700; line-height: 1; font-variant-numeric: tabular-nums; letter-spacing: -0.5px; }
.p-pct small { font-size: 13px; color: var(--muted); font-weight: 600; margin-left: 1px; }
.p-side { text-align: right; font-size: 12px; font-variant-numeric: tabular-nums; }
.p-side .p-count { font-weight: 600; }
.p-side .p-bytes { color: var(--muted); }
.meter { height: 6px; background: var(--border); border-radius: 3px; overflow: hidden; margin-top: 8px; }
.meter > div { height: 100%; background: var(--accent); transition: width .4s; }
@media (prefers-reduced-motion: reduce) {
  .meter > div { transition: none; }
}
.tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; margin-top: 8px; }
.tile { background: var(--bg); border-radius: 7px; padding: 4px 7px; display: flex; flex-direction: column; min-width: 0; }
.tile .label { color: var(--muted); font-size: 11px; }
.tile .value { font-weight: 600; font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.counts { display: flex; gap: 2px 10px; flex-wrap: wrap; margin-top: 8px; font-size: 12px; color: var(--muted); }
.counts span { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; }
.counts span::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.counts b { color: var(--text); font-weight: 600; }
.counts .c-active { color: var(--info); }
.counts .c-done { color: var(--ok); }
.counts .c-error { color: var(--danger); }

.foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.watch-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
.watch-row button[data-act="watch"] { min-height: 28px; padding: 3px 10px; font-size: 12px; }
.watch-on { display: inline-flex; align-items: center; gap: 6px; padding: 2px 10px; border-radius: 999px; background: var(--info-soft); color: var(--info); font-weight: 600; }
.watch-on::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.foot button[data-act="toggle"] { min-height: 30px; padding: 3px 12px; font-size: 12px; }

/* 選んで追加 */
.pick-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.pick-count { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.list { max-height: min(300px, 45vh); overflow: auto; border: 1px solid var(--border); border-radius: 10px; padding: 0 8px; }
.item { display: flex; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--border); align-items: flex-start; cursor: pointer; content-visibility: auto; contain-intrinsic-size: auto 44px; }
.item:last-child { border-bottom: 0; }
.item.queued { cursor: default; opacity: .65; }
.item .name { flex: 1; min-width: 0; word-break: break-all; font-size: 12px; }
.item .sub { color: var(--muted); font-size: 11px; }
.item .tag { color: var(--info); font-size: 11px; }
.item .tag:empty { display: none; }
.item .tag.ng { color: var(--danger); }
.item .size { color: var(--muted); white-space: nowrap; font-size: 11px; font-variant-numeric: tabular-nums; }
.search { width: 100%; font: inherit; font-size: 12px; min-height: 32px; padding: 5px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--text); }
.search::placeholder { color: var(--muted); }
.list-empty { color: var(--muted); font-size: 12px; padding: 10px 0; text-align: center; }
.item.done .tag { color: var(--ok); }
.filters { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; }
.chip { min-height: 26px; padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; color: var(--muted); }
.chip.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent-strong); }
.chip .n { margin-left: 4px; font-weight: 500; font-variant-numeric: tabular-nums; }
.min-size { margin-left: auto; font: inherit; font-size: 11px; min-height: 26px; padding: 2px 6px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--text); }
.pick-actions { display: flex; gap: 6px; }
.pick-actions .primary { flex: 1; }
`;

/** パネルの部品どうしで使う、共通の道具 */
interface PanelContext {
  token: string;
  q: <T extends HTMLElement = HTMLElement>(sel: string) => T;
  setStatus: (text: string, kind?: '' | 'ok' | 'ng') => void;
  /** ボタンを押している間は無効にして、失敗はパネルに出す */
  busy: (button: HTMLButtonElement, fn: () => Promise<void>) => Promise<void>;
}

/**
 * 共有ページにパネルを付ける。中身は役割ごとに分けてある:
 * - setupStatus: 全体の状態（実行中・停止中）と、このリンクの進み具合
 * - setupAdding: 全部キューに追加・選んで追加
 */
function mount(token: string): { host: HTMLElement; dispose: () => void } {
  const host = document.createElement('div');
  host.id = 'linkex-jd2-panel';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>${STYLE}</style>
    <div class="panel">
      <div class="head">
        <span class="logo">${LOGO}</span>
        <span class="title">Linkex JD2</span>
        <span class="mini" hidden><span class="ring"></span><span class="mini-text"></span></span>
        <span class="pill engine-pill">停止中</span>
        <button class="icon" data-act="collapse" title="小さくする" aria-label="小さくする"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9" /></svg></button>
      </div>
      <div class="body">
        <div class="share" hidden>
          <span class="label">この共有</span>
          <span class="value share-size"></span>
        </div>
        <div class="actions">
          <button class="primary" data-act="all">全部キューに追加</button>
          <button data-act="pick">選んで追加</button>
        </div>
        <div class="watch-row">
          <button data-act="watch" title="今の中身を基準に、これから足されたファイルを見張ります（新着は自動でキューに入り、全部終わっていれば開始します）">新着を見張る</button>
          <span class="watch-on" hidden>見張り中</span>
          <button class="link" data-act="watch-open" hidden>扱いを変える</button>
        </div>
        <div class="folder" hidden>
          <div class="share folder-line">
            <span class="label">このフォルダ</span>
            <span class="value folder-name"></span>
          </div>
          <div class="actions">
            <button class="primary" data-act="folder-all">このフォルダを全部追加</button>
            <button data-act="folder-pick">このフォルダから選ぶ</button>
          </div>
        </div>
        <label class="check"><input type="checkbox" data-act="autostart" checked /> 追加したら開始する</label>
        <input type="search" class="search" placeholder="ファイル名・フォルダ名で絞り込み" aria-label="ファイルを検索" hidden />
        <div class="filters" hidden>
          <span class="kinds" role="group" aria-label="種類で絞り込み"></span>
          <select class="min-size" aria-label="大きさで絞り込み">
            <option value="0">大きさを問わない</option>
            <option value="1048576">1MB以上</option>
            <option value="10485760">10MB以上</option>
            <option value="104857600">100MB以上</option>
            <option value="1073741824">1GB以上</option>
          </select>
        </div>
        <div class="pick-head" hidden>
          <label class="check"><input type="checkbox" data-act="select-all" checked /> <span class="select-all-label">すべて選択</span></label>
          <span class="pick-count"></span>
        </div>
        <div class="list" hidden></div>
        <div class="pick-actions" hidden>
          <button class="primary" data-act="add-selected">選んだファイルを追加</button>
          <button data-act="pick-cancel">やめる</button>
        </div>
        <div class="status" aria-live="polite"></div>
        <div class="progress" hidden>
          <div class="p-top">
            <div class="p-pct"></div>
            <div class="p-side"><div class="p-count"></div><div class="p-bytes"></div></div>
          </div>
          <div class="meter"><div class="p-bar" style="width: 0"></div></div>
          <div class="tiles" hidden>
            <div class="tile"><span class="label">速度</span><span class="value t-speed">-</span></div>
            <div class="tile"><span class="label">残り</span><span class="value t-left">-</span></div>
            <div class="tile"><span class="label">残り時間</span><span class="value t-eta">-</span></div>
          </div>
          <div class="counts"></div>
        </div>
        <div class="foot">
          <button class="link" data-act="dashboard">専用ページを開く</button>
          <button data-act="toggle" hidden>開始</button>
        </div>
      </div>
    </div>`;
  document.documentElement.append(host);

  const q = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector(sel) as T;
  const panel = q<HTMLDivElement>('.panel');
  const body = q<HTMLDivElement>('.body');
  const status = q<HTMLDivElement>('.status');
  const mini = q<HTMLSpanElement>('.head .mini');

  const setStatus = (text: string, kind: '' | 'ok' | 'ng' = '') => {
    status.textContent = text;
    status.className = `status ${kind}`;
  };

  const busy = async (button: HTMLButtonElement, fn: () => Promise<void>) => {
    button.disabled = true;
    try {
      await fn();
    } catch (e) {
      setStatus(errorText(e), 'ng');
    } finally {
      button.disabled = false;
    }
  };
  const ctx: PanelContext = { token, q, setStatus, busy };

  // ---------- 小さくする（状態は覚えておく） ----------
  const collapseButton = q<HTMLButtonElement>('[data-act="collapse"]');
  const isCollapsed = () => panel.classList.contains('collapsed');
  const setCollapsed = (collapsed: boolean) => {
    panel.classList.toggle('collapsed', collapsed);
    body.hidden = collapsed;
    mini.hidden = !collapsed || !q('.mini-text').textContent;
    collapseButton.innerHTML = collapsed ? ICON_PLUS : ICON_MINUS;
    collapseButton.title = collapsed ? 'Linkex JD2 を開く' : '小さくする';
    collapseButton.setAttribute('aria-label', collapseButton.title);
    // 開いているか閉じているかを、読み上げでも伝える
    collapseButton.setAttribute('aria-expanded', String(!collapsed));
  };
  collapseButton.addEventListener('click', () => {
    const collapsed = !isCollapsed();
    setCollapsed(collapsed);
    void chrome.storage.local.set({ panelCollapsed: collapsed });
  });
  void chrome.storage.local.get('panelCollapsed').then((v) => setCollapsed(v.panelCollapsed === true));

  const statusView = setupStatus(ctx, isCollapsed);
  const adding = setupAdding(ctx);
  const watching = setupWatch(ctx);

  const onQueue = (all: QueueItem[]) => {
    statusView.setQueue(all);
    adding.setQueue(all);
  };
  void chrome.storage.local.get([QUEUE_KEY, ENGINE_KEY, WATCHES_KEY]).then((v) => {
    watching.setWatches(v[WATCHES_KEY]);
    statusView.setEngine(v[ENGINE_KEY] as EngineState | undefined);
    onQueue((v[QUEUE_KEY] as QueueItem[] | undefined) ?? []);
  });
  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local') return;
    if (changes[QUEUE_KEY]) onQueue((changes[QUEUE_KEY].newValue as QueueItem[] | undefined) ?? []);
    if (changes[ENGINE_KEY]) statusView.setEngine(changes[ENGINE_KEY].newValue as EngineState | undefined);
    if (changes[WATCHES_KEY]) watching.setWatches(changes[WATCHES_KEY].newValue);
    if (changes[HASHES_KEY]) adding.setHashes((changes[HASHES_KEY].newValue as Record<string, unknown> | undefined) ?? {});
    if (changes[WALK_PROGRESS_KEY]) {
      adding.onWalkProgress(changes[WALK_PROGRESS_KEY].newValue as Record<string, WalkProgress> | undefined);
    }
  };
  chrome.storage.onChanged.addListener(onStorage);

  q<HTMLButtonElement>('[data-act="dashboard"]').addEventListener('click', () => {
    void send({ type: 'dashboard.open' });
  });

  return {
    host,
    dispose: () => {
      chrome.storage.onChanged.removeListener(onStorage);
      statusView.dispose();
      adding.dispose();
    },
  };
}

/** 新着を見張る（見張っていれば「見張り中」と、専用ページの見張りタブへの入口を出す） */
function setupWatch({ token, q, setStatus, busy }: PanelContext): { setWatches: (stored: unknown) => void } {
  const button = q<HTMLButtonElement>('[data-act="watch"]');
  const on = q<HTMLSpanElement>('.watch-on');
  const open = q<HTMLButtonElement>('[data-act="watch-open"]');
  button.addEventListener('click', () =>
    busy(button, async () => {
      button.textContent = '読み込み中…';
      setStatus('共有の今の中身を読み込んでいます（基準にします）…');
      try {
        const res = await send({ type: 'watch.add', text: token });
        if (!res.ok) throw new Error(res.error);
        const r = res.data;
        if (r.failed.length) throw new Error(r.failed[0].error);
        if (r.added.length) {
          setStatus(`見張りに足しました（今ある ${r.added[0].files}件を基準に、これから足されたファイルを扱います）`, 'ok');
        } else {
          setStatus('もう見張っています', 'ok');
        }
      } finally {
        button.textContent = '新着を見張る';
      }
    }),
  );
  open.addEventListener('click', () => {
    void send({ type: 'dashboard.open', tab: 'watch' });
  });
  return {
    setWatches: (stored) => {
      const watched = normalizeWatches(stored).some((w) => w.token === token);
      button.hidden = watched;
      on.hidden = !watched;
      open.hidden = !watched;
    },
  };
}

/** 全体の状態（実行中・停止中）と、このリンクの進み具合 */
function setupStatus(
  { token, q, busy }: PanelContext,
  isCollapsed: () => boolean,
): { setEngine: (engine: EngineState | undefined) => void; setQueue: (all: QueueItem[]) => void; dispose: () => void } {
  const mini = q<HTMLSpanElement>('.head .mini');
  // ---------- 全体の状態（実行中・停止中） ----------
  let engine: EngineState | undefined;
  const toggleButton = q<HTMLButtonElement>('[data-act="toggle"]');
  const renderEngine = () => {
    const view = engineView(engine, mine);
    const pill = q('.engine-pill');
    pill.textContent = view.pill;
    pill.className = `pill engine-pill ${view.tone}`;
    pill.title = view.message;
    toggleButton.textContent = view.paused ? '開始' : '一時停止';
    toggleButton.dataset.icon = view.paused ? 'play' : 'pause';
    toggleButton.className = view.paused ? 'primary' : '';
  };
  toggleButton.addEventListener('click', () =>
    busy(toggleButton, async () => {
      const res = await send({ type: engine?.paused === false ? 'queue.pause' : 'queue.start' });
      if (!res.ok) throw new Error(res.error);
    }),
  );

  // ---------- このリンクの進み具合 ----------
  let mine: QueueItem[] = [];
  /** JD2から取った今の進み具合（jdId → 取得済みバイト・速度） */
  let live = new Map<string, { completed: number; speed: number }>();

  const renderProgress = () => {
    const box = q<HTMLDivElement>('.progress');
    box.hidden = mine.length === 0;
    toggleButton.hidden = mine.length === 0;
    if (mine.length === 0) {
      q('.mini-text').textContent = '';
      mini.hidden = true;
      return;
    }
    const s = overviewOf(mine, live);
    q('.p-pct').innerHTML = percentHtml(s);
    q('.p-count').textContent = countText(s);
    q('.p-bytes').textContent = bytesText(s);
    setBar(q('.p-bar'), s.pct, 'この共有の進み具合');

    const busyNow = s.counts.active + s.counts.waiting > 0;
    q('.tiles').hidden = !busyNow;
    q('.t-speed').textContent = speedText(s);
    q('.t-left').textContent = leftText(s);
    q('.t-eta').textContent = etaText(s);
    q('.counts').replaceChildren(...countChips(s.counts));

    q('.mini-text').textContent = `${Math.floor(s.pct)}%・${s.counts.done}/${s.target}`;
    q<HTMLSpanElement>('.ring').style.setProperty('--p', `${s.pct}%`);
    mini.hidden = !isCollapsed();
  };

  const setQueue = (all: QueueItem[]) => {
    mine = all.filter((i) => i.shareToken === token);
    renderProgress();
    // 一時停止中の文（JD2 に渡した件数）は、このリンクの件から数える
    renderEngine();
  };

  // ダウンロード中のファイルがあり、ページが見えているときだけ、JD2に速度を聞きに行く
  const speedTimer = setInterval(async () => {
    if (document.visibilityState !== 'visible' || !mine.some((i) => i.state === 'downloading')) {
      if (live.size) {
        live = new Map();
        renderProgress();
      }
      return;
    }
    const res = await send({ type: 'jd.active' });
    live = new Map(res.ok ? res.data.active.map((a) => [a.jdId, { completed: a.completedLength, speed: a.downloadSpeed }]) : []);
    renderProgress();
  }, 1500);

  return {
    setEngine: (next) => {
      engine = next;
      renderEngine();
    },
    setQueue,
    dispose: () => clearInterval(speedTimer),
  };
}

/** 全部キューに追加・選んで追加 */
function setupAdding({ token, q, setStatus, busy }: PanelContext): {
  setQueue: (all: QueueItem[]) => void;
  /** ダウンロード済みの記録（中身のハッシュ → 名前・時刻）が変わった */
  setHashes: (hashes: Record<string, unknown>) => void;
  /** 共有を読んでいる途中の件数（読み込みごと。いま読んでいるものだけ表示する） */
  onWalkProgress: (all: Record<string, WalkProgress> | undefined) => void;
  dispose: () => void;
} {
  const list = q<HTMLDivElement>('.list');
  const pickActions = q<HTMLDivElement>('.pick-actions');
  const pickHead = q<HTMLDivElement>('.pick-head');
  const autostart = q<HTMLInputElement>('[data-act="autostart"]');
  const selectAll = q<HTMLInputElement>('[data-act="select-all"]');
  const search = q<HTMLInputElement>('.search');
  /** 一覧に出している読み取り結果。collapseRoot は追加するときにそのまま渡す（全体から選んでもフォルダから選んでも保存先がそろう） */
  let walked: { shareName: string; files: WalkedFile[]; collapseRoot: boolean } | null = null;
  /** このリンクのファイルで、キューに入っているもの（共有側のID → 件） */
  let queued = new Map<string, QueueItem>();
  /** ほかの共有の件のうち、キューに入っている中身のハッシュ（→ その件） */
  let queuedHashes = new Map<string, QueueItem>();
  /** 一覧のファイルのうち、同じ中身が一覧の前のほうにあるもの（追加しても入らないので選べなくする） */
  let copies = new Set<string>();
  /** ダウンロード済みの記録にある中身のハッシュ。「選んで追加」を開いたときに読む */
  let downloaded: Set<string> | null = null;
  const filters = q<HTMLDivElement>('.filters');
  const minSize = q<HTMLSelectElement>('.min-size');
  /** 「選んで追加」の種類の絞り込み（null ならすべて） */
  let kind: FileKind | null = null;

  /** warning: 大きすぎて一部を読み切れなかったときの知らせ（読めた分は追加している） */
  const afterAdd = async (
    r: { added: number; addedBytes: number; alreadyQueued: number; sameContent: number },
    warning?: string | null,
  ) => {
    const { added, addedBytes, alreadyQueued: already, sameContent } = r;
    const notes: string[] = [];
    if (already) notes.push(`すでにあった ${already}件`);
    if (sameContent) notes.push(`同じ中身のため省いた ${sameContent}件`);
    let text = `${added}件（${formatBytes(addedBytes)}）をキューに追加しました${notes.length ? `（${notes.join('・')}）` : ''}`;
    if (added === 0 && already > 0 && !sameContent) text = `すべてキューに入っています（${already}件）`;
    let ok = true;
    if (autostart.checked && added > 0) {
      const res = await send({ type: 'queue.start' });
      text += res.ok ? '。処理を開始しました' : `。開始できませんでした: ${res.error}`;
      ok = res.ok;
    }
    if (warning) {
      text += `。${warning}`;
      ok = false;
    }
    // 追加はできても、開始できなかった・読み切れなかったら気づけるよう赤で出す
    setStatus(text, ok ? 'ok' : 'ng');
  };

  // ---------- この共有の大きさ ----------
  const showShareSize = (files: WalkedFile[]) => {
    const bytes = files.reduce((sum, f) => sum + (f.size ?? 0), 0);
    const unknown = files.filter((f) => f.size == null).length;
    q('.share-size').textContent =
      `${files.length.toLocaleString()}件・${formatBytes(bytes)}${unknown ? `（不明 ${unknown}件）` : ''}`;
    q('.share').hidden = false;
  };

  // ---------- 共有の中身を読む ----------
  /** 読み込み中か（途中経過を表示するため）。読んでいるもの（共有・フォルダ）の呼び名 */
  let loading = false;
  let loadingWhat = '共有';
  /** 読んでいるもの（共有全体かフォルダか）の印。途中経過はこれで選ぶ（先読みのほかの読み込みと混ぜない） */
  let loadingKey = walkKey(token);
  /** 押す前（マウスを乗せたとき）に読み始めておく。結果は Service Worker が覚えていて、押したときに使われる */
  let prefetched = false;
  const prefetch = () => {
    if (prefetched) return;
    prefetched = true;
    void send({ type: 'share.walk', token }).then((res) => {
      if (res.ok) showShareSize(res.data.files);
      else prefetched = false;
    });
  };
  const withLoading = async <T>(fn: () => Promise<T>, what = '共有', path: string[] = []): Promise<T> => {
    loading = true;
    loadingWhat = what;
    loadingKey = walkKey(token, path);
    setStatus(`${what}の中身を読み込み中…`);
    try {
      return await fn();
    } finally {
      loading = false;
    }
  };

  // ---------- 選んで追加 ----------
  /**
   * 一覧の行。作ったときに覚えておき、毎回ページから探し直さない
   * （何万件もある共有で、絞り込みやキューの更新のたびに全部を探すと重い）
   */
  type Row = { file: WalkedFile; row: HTMLLabelElement; box: HTMLInputElement; tag: HTMLDivElement; tagKey: string };
  let rows: Row[] = [];
  /** 選べて、いま表示されているもの（絞り込んでいるときは、追加も件数もこれだけが対象） */
  const shownRows = () => rows.filter((r) => !r.box.disabled && !r.row.hidden);

  const updatePickCount = () => {
    if (!walked) return;
    const visible = shownRows();
    const checked = visible.filter((r) => r.box.checked);
    const bytes = checked.reduce((sum, r) => sum + (r.file.size ?? 0), 0);
    q('.pick-count').textContent = `${checked.length} / ${visible.length}件・${formatBytes(bytes)}`;
    selectAll.checked = visible.length > 0 && checked.length === visible.length;
    selectAll.disabled = visible.length === 0;
    q<HTMLButtonElement>('[data-act="add-selected"]').disabled = checked.length === 0;
  };

  /**
   * キューに入っているファイルと、同じ中身をもう落としてあるファイルに印を付けて、選べないようにする
   * （落とし済みの中身は、追加しても「重複のため省略」になるため）。印を付けた件数を返す
   */
  const markQueued = (): { queued: number; downloaded: number; copies: number } => {
    const marked = { queued: 0, downloaded: 0, copies: 0 };
    for (const r of rows) {
      const { file, row, box, tag } = r;
      const item = queued.get(file.id);
      const sameHash = !item && file.hash ? queuedHashes.get(file.hash) : undefined;
      const done = !item && !sameHash && file.hash !== null && downloaded?.has(file.hash) === true;
      const copy = !item && !sameHash && !done && copies.has(file.id);
      const blocked = Boolean(item || sameHash || done || copy);
      let text = '';
      let ng = false;
      if (item) {
        text = `キューにあり（${STATE_LABELS[item.state]}）`;
        ng = GROUP_OF[item.state] === 'error';
        marked.queued++;
      } else if (sameHash) {
        const where = sameHash.shareToken === token ? 'この共有の別の場所' : '別の共有';
        text = `同じ中身が${where}でキューにあり（${STATE_LABELS[sameHash.state]}）`;
        marked.queued++;
      } else if (done) {
        text = '同じ中身をダウンロード済み';
        marked.downloaded++;
      } else if (copy) {
        text = '同じ中身がこの一覧の前のほうにあり';
        marked.copies++;
      }
      // 変わった行だけ書き換える（キューは処理中に何度も変わり、そのたびに全行を書き直すと重い）
      const key = `${blocked ? 1 : 0}${done || item?.state === 'done' ? 1 : 0}${ng ? 1 : 0}${text}`;
      if (key === r.tagKey) continue;
      r.tagKey = key;
      row.classList.toggle('queued', blocked);
      row.classList.toggle('done', done || item?.state === 'done');
      box.disabled = blocked;
      if (blocked) box.checked = false;
      tag.textContent = text;
      tag.className = `tag${ng ? ' ng' : ''}`;
    }
    updatePickCount();
    return marked;
  };

  /** 検索欄の語・種類・大きさで一覧を絞り込む（選んだ状態はそのまま残す） */
  const applySearch = () => {
    if (!walked) return;
    const query = search.value;
    const min = Number(minSize.value) || 0;
    let shown = 0;
    for (const { row, file } of rows) {
      // 大きさで絞っているときは、大きさが分からないファイルは出さない
      const sizeOk = min === 0 || (file.size !== null && file.size >= min);
      const hidden = !(matchesQuery(file, query) && (kind === null || fileKind(file.name) === kind) && sizeOk);
      if (row.hidden !== hidden) row.hidden = hidden;
      if (!hidden) shown++;
    }
    const filtering = query.trim() !== '' || kind !== null || min > 0;
    q('.select-all-label').textContent = filtering ? '表示中をすべて選択' : 'すべて選択';
    let empty = list.querySelector<HTMLDivElement>('.list-empty');
    if (shown === 0) {
      if (!empty) {
        empty = el('div', 'list-empty', '一致するファイルはありません');
        list.append(empty);
      }
    } else empty?.remove();
    updatePickCount();
  };
  search.addEventListener('input', applySearch);
  minSize.addEventListener('change', applySearch);

  /** 種類の絞り込みの札を作る（この共有にある種類だけ。1種類しかなければ出さない） */
  const renderKinds = () => {
    const counts = new Map<FileKind, number>();
    for (const f of walked!.files) {
      const k = fileKind(f.name);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const kinds = (Object.keys(KIND_LABELS) as FileKind[]).filter((k) => counts.has(k));
    const chips: (FileKind | null)[] = kinds.length > 1 ? [null, ...kinds] : [];
    q('.kinds').replaceChildren(
      ...chips.map((k) => {
        const chip = el('button', `chip${kind === k ? ' active' : ''}`, k === null ? 'すべて' : KIND_LABELS[k]);
        chip.type = 'button';
        chip.setAttribute('aria-pressed', String(kind === k));
        chip.append(el('span', 'n', String(k === null ? walked!.files.length : counts.get(k))));
        chip.addEventListener('click', () => {
          kind = k;
          renderKinds();
          applySearch();
        });
        return chip;
      }),
    );
  };
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && search.value) {
      e.preventDefault();
      e.stopPropagation();
      search.value = '';
      applySearch();
    }
  });

  const closePick = () => {
    list.hidden = true;
    pickActions.hidden = true;
    pickHead.hidden = true;
    search.hidden = true;
    filters.hidden = true;
  };

  const allButton = q<HTMLButtonElement>('[data-act="all"]');
  allButton.addEventListener('click', () =>
    busy(allButton, async () => {
      closePick();
      const res = await withLoading(() =>
        send({
          type: 'queue.add',
          text: token,
        }),
      );
      if (!res.ok) throw new Error(res.error);
      if (res.data.failed.length) throw new Error(`読み込めませんでした: ${res.data.failed[0].error}`);
      await afterAdd(res.data, res.data.incomplete[0]?.text);
    }),
  );

  const pickButton = q<HTMLButtonElement>('[data-act="pick"]');
  for (const b of [allButton, pickButton]) {
    b.addEventListener('pointerenter', prefetch);
    b.addEventListener('focus', prefetch);
  }
  /** 「選んで追加」の一覧を開く。path があれば、そのフォルダから下だけを出す */
  const openPick = async (path?: string[]) => {
    const [res, stored] = await Promise.all([
      withLoading(() => send({ type: 'share.walk', token, ...(path ? { path } : {}) }), path ? 'フォルダ' : '共有', path),
      chrome.storage.local.get(HASHES_KEY),
    ]);
    if (!res.ok) throw new Error(res.error);
    {
      walked = res.data;
      copies = laterCopies(walked.files);
      downloaded = new Set(Object.keys((stored[HASHES_KEY] as Record<string, unknown> | undefined) ?? {}));
      // 「この共有」の欄は共有全体の大きさなので、フォルダから読んだときは書き換えない
      if (path) showFolderSize(walked.files, path);
      else showShareSize(walked.files);
      // 何万件もあると、引数に広げて渡すだけで「Maximum call stack size exceeded」になるので、まとめてから入れる
      const fragment = document.createDocumentFragment();
      rows = walked.files.map((f) => {
        const row = el('label', 'item');
        const box = el('input');
        box.type = 'checkbox';
        box.checked = true;
        const name = el('div', 'name', f.name);
        if (f.folders.length) name.append(el('div', 'sub', f.folders.join(' / ')));
        const tag = el('div', 'tag');
        name.append(tag);
        row.append(box, name, el('span', 'size', formatBytes(f.size)));
        fragment.append(row);
        return { file: f, row, box, tag, tagKey: '' };
      });
      list.replaceChildren(fragment);
      list.hidden = false;
      pickActions.hidden = false;
      pickHead.hidden = false;
      search.hidden = false;
      search.value = '';
      filters.hidden = false;
      kind = null;
      minSize.value = '0';
      renderKinds();
      applySearch();
      const marked = markQueued();
      // 全体の件数とサイズは「この共有」の欄に出している
      const notes: string[] = [];
      if (marked.queued) notes.push(`${marked.queued}件はキューにあり`);
      if (marked.downloaded) notes.push(`${marked.downloaded}件はダウンロード済み`);
      if (marked.copies) notes.push(`${marked.copies}件は同じ中身が一覧の前のほうにあり`);
      // 大きすぎて読み切れなかったら、一覧に全部は出ていないことを知らせる
      const warning = truncatedText(res.data.truncated);
      if (warning) notes.push(warning);
      setStatus(notes.length ? `うち ${notes.join('・')}` : '');
    }
  };
  pickButton.addEventListener('click', () => busy(pickButton, () => openPick()));

  // チェックの変化は一覧でまとめて受ける（何万行それぞれに受け手を付けない）
  list.addEventListener('change', updatePickCount);
  selectAll.addEventListener('change', () => {
    for (const r of shownRows()) r.box.checked = selectAll.checked;
    updatePickCount();
  });

  q<HTMLButtonElement>('[data-act="pick-cancel"]').addEventListener('click', () => {
    closePick();
    setStatus('');
  });

  const addSelected = q<HTMLButtonElement>('[data-act="add-selected"]');
  addSelected.addEventListener('click', () =>
    busy(addSelected, async () => {
      if (!walked) return;
      const files = shownRows()
        .filter((r) => r.box.checked)
        .map((r) => r.file);
      if (files.length === 0) throw new Error('ファイルが選ばれていません');
      const res = await send({
        type: 'queue.addFiles',
        token,
        shareName: walked.shareName,
        files,
        // 選んだ分ではなく共有全体で決めた値を使う（選び方で保存先が変わらないように）
        collapseRoot: walked.collapseRoot,
      });
      if (!res.ok) throw new Error(res.error);
      // 一覧は閉じずに残し、続けて選べるようにする（追加した行は、キューの更新で「キューにあり」になり選べなくなる）
      await afterAdd(res.data);
    }),
  );

  // ---------- 今開いているフォルダ ----------
  /** 共有ページで今開いているフォルダ（共有のいちばん上からの名前の並び）。いちばん上・分からないときは null */
  let folderPath: string[] | null = null;
  const folderBox = q<HTMLDivElement>('.folder');
  const folderName = q<HTMLSpanElement>('.folder-name');
  /** 読んだフォルダの大きさ（フォルダごとに覚え、そのフォルダに戻ったときにも出す） */
  const folderSizes = new Map<string, string>();
  const folderKey = (path: string[]) => path.join('\u0000');
  const renderFolderName = () => {
    if (!folderPath) return;
    const name = folderPath[folderPath.length - 1];
    const size = folderSizes.get(folderKey(folderPath));
    folderName.textContent = size ? `${name}（${size}）` : name;
    folderName.title = folderPath.join(' / ');
  };
  /** 読み込んでいるあいだに別のフォルダへ移っていることがあるので、読んだフォルダの並びを受け取る */
  const showFolderSize = (files: WalkedFile[], path: string[]) => {
    const bytes = files.reduce((sum, f) => sum + (f.size ?? 0), 0);
    folderSizes.set(folderKey(path), `${files.length.toLocaleString()}件・${formatBytes(bytes)}`);
    renderFolderName();
  };
  const updateFolder = () => {
    const path = readCrumbs();
    const next = path && path.length > 0 ? path : null;
    if (folderKey(next ?? []) === folderKey(folderPath ?? [])) return;
    folderPath = next;
    folderBox.hidden = folderPath === null;
    renderFolderName();
  };
  // パンくずが変わったら（フォルダを開いた・上に戻った）読み直す。ページは細かく書き換わるので、まとめてから読む
  let folderTimer: ReturnType<typeof setTimeout> | undefined;
  const folderObserver = new MutationObserver(() => {
    clearTimeout(folderTimer);
    folderTimer = setTimeout(updateFolder, 200);
  });
  folderObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  updateFolder();

  const folderAll = q<HTMLButtonElement>('[data-act="folder-all"]');
  const folderPick = q<HTMLButtonElement>('[data-act="folder-pick"]');
  const prefetchFolder = () => {
    if (folderPath) void send({ type: 'share.walk', token, path: folderPath });
  };
  for (const b of [folderAll, folderPick]) {
    b.addEventListener('pointerenter', prefetchFolder);
    b.addEventListener('focus', prefetchFolder);
  }
  folderAll.addEventListener('click', () =>
    busy(folderAll, async () => {
      const path = folderPath;
      if (!path) return;
      closePick();
      const res = await withLoading(() => send({ type: 'share.walk', token, path }), 'フォルダ', path);
      if (!res.ok) throw new Error(res.error);
      showFolderSize(res.data.files, path);
      const added = await send({
        type: 'queue.addFiles',
        token,
        shareName: res.data.shareName,
        files: res.data.files,
        collapseRoot: res.data.collapseRoot,
      });
      if (!added.ok) throw new Error(added.error);
      await afterAdd(added.data);
    }),
  );
  folderPick.addEventListener('click', () =>
    busy(folderPick, async () => {
      if (folderPath) await openPick(folderPath);
    }),
  );

  return {
    dispose: () => {
      folderObserver.disconnect();
      clearTimeout(folderTimer);
    },
    setQueue: (all) => {
      queued = new Map(all.filter((i) => i.shareToken === token).map((i) => [i.sourceFileId, i]));
      // 省略した件は、ほかの件と同じ中身だったもの。印の元にはしない
      queuedHashes = new Map(
        // この共有の件も入れる（名前やフォルダが違っても同じ中身なら、追加しても入らない）。ファイルそのものの件は先に見分ける
        all.filter((i) => i.hash && i.state !== 'skipped').map((i) => [i.hash!, i]),
      );
      if (walked && !list.hidden) markQueued();
    },
    setHashes: (hashes) => {
      if (downloaded === null) return;
      downloaded = new Set(Object.keys(hashes));
      if (walked && !list.hidden) markQueued();
    },
    onWalkProgress: (all) => {
      if (!loading) return;
      const p = all?.[loadingKey];
      if (p?.phase === 'tab') setStatus('Linkexのタブを準備中…');
      else if (p) {
        const counts = `${p.files.toLocaleString()}件・${formatBytes(p.bytes)}（フォルダ ${p.folders}）`;
        setStatus(
          p.waitSec
            ? `${loadingWhat}の中身を読み込み中… ${counts}。Linkexの回数の上限（1分600回）に合わせて待っています（あと約${p.waitSec}秒）`
            : `${loadingWhat}の中身を読み込み中… ${counts}`,
        );
      }
    },
  };
}

/**
 * Linkex の共有ページのパンくずを読み、今開いているフォルダの名前の並びを返す。
 * いちばん上（区切りが無い）・分からないときは null（どちらもフォルダ用のボタンは出さない）。
 * パンくずは区切りの印（icon-breadcrumb_slash）で並んでいる。見えている分は深いと途中が「…」になるが、
 * 幅を測るための見えない写しに全段が入っているので、区切りを持つ並びをすべて拾い、crumbPath で選ぶ
 */
function readCrumbs(): string[] | null {
  const parents = new Set<Element>();
  for (const slash of document.querySelectorAll('.icon-breadcrumb_slash')) {
    if (slash.parentElement) parents.add(slash.parentElement);
  }
  const lists: string[][] = [];
  for (const parent of parents) {
    const names = Array.from(parent.children)
      // 名前の段だけ（区切りの印・省略の印・幅を測るための見えない部品は除く）
      .filter(
        (el) =>
          !el.classList.contains('icon-breadcrumb_slash') && !el.classList.contains('invisible') && el.childElementCount === 0,
      )
      .map((el) => el.textContent ?? '');
    if (names.length > 0) lists.push(names);
  }
  return crumbPath(lists);
}

// 共有ページはページ遷移せずにURLが変わることがあるので、URLの変化を見て付け直す
let current: { token: string; host: HTMLElement; dispose: () => void } | null = null;
function sync() {
  const token = parseShareToken(location.href);
  if (current && current.token === token) return;
  current?.host.remove();
  current?.dispose();
  current = token ? { token, ...mount(token) } : null;
}
sync();
setInterval(sync, 1000);
