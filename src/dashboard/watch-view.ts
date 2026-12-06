/**
 * 専用ページの「見張り」タブ。見張っている共有の一覧と、登録・扱いの変更・読み直し・新着の追加と見送り。
 * 一覧は storage の watches を読み、変わった共有の行だけ作り直す（選んでいる欄・ボタンを保つため）
 */
import { send } from '../shared/messages';
import { describeError, errorText } from '../shared/error-text';
import { formatBytes } from '../shared/files';
import { normalizeSettings, SETTINGS_KEY } from '../shared/settings';
import {
  clockText,
  DEFAULT_WATCH_MODE,
  nextCheckText,
  normalizeWatches,
  WATCH_MODES,
  WATCHES_KEY,
  type WatchedShare,
  type WatchMode,
} from '../shared/share-watch';
import { ArmedKeys } from '../ui/confirm';
import { el, reconcile } from '../ui/dom';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** 新着の一覧に名前を出す数（ほかは件数だけ） */
const PENDING_SHOWN = 10;

const MODE_ORDER: WatchMode[] = ['start', 'add', 'notify'];

function modeSelect(value: WatchMode, label: string): HTMLSelectElement {
  const select = el('select');
  select.setAttribute('aria-label', label);
  for (const mode of MODE_ORDER) {
    const option = el('option', '', WATCH_MODES[mode].label);
    option.value = mode;
    option.title = WATCH_MODES[mode].hint;
    select.append(option);
  }
  select.value = value;
  select.title = WATCH_MODES[value].hint;
  return select;
}

const shareUrl = (token: string) => `https://www.linkex.io/f/${encodeURIComponent(token)}`;

export function setupWatchView(onError: (e: unknown) => void, log: (label: string, value?: unknown) => void) {
  let watches: WatchedShare[] | null = null;
  let intervalHours = normalizeSettings(undefined).watchIntervalHours;
  /** 今読み直している共有（ボタンを「読み直し中」にする） */
  const checking = new Set<string>();
  /** 「いま読み直す」の結果（行に添える） */
  const lastResult = new Map<string, string>();
  const armed = new ArmedKeys(() => render());

  const list = $<HTMLUListElement>('watch-list');
  const checkAll = $<HTMLButtonElement>('watch-check-all');
  const addButton = $<HTMLButtonElement>('watch-add');
  const addResult = $('watch-add-result');
  const input = $<HTMLTextAreaElement>('watch-input');

  // ---------- 登録 ----------
  const addMode = $<HTMLSelectElement>('watch-mode');
  addMode.replaceWith(Object.assign(modeSelect(DEFAULT_WATCH_MODE, '新着の扱い'), { id: 'watch-mode' }));
  const modeOf = () => ($<HTMLSelectElement>('watch-mode').value as WatchMode) || DEFAULT_WATCH_MODE;
  $<HTMLSelectElement>('watch-mode').addEventListener('change', (ev) => {
    const s = ev.currentTarget as HTMLSelectElement;
    s.title = WATCH_MODES[s.value as WatchMode].hint;
  });

  const showAddResult = (text: string, kind: '' | 'ok' | 'ng') => {
    addResult.textContent = text;
    addResult.className = `add-result ${kind}`;
  };
  addButton.addEventListener('click', async () => {
    if (!input.value.trim()) {
      showAddResult('共有URLを貼り付けてください', 'ng');
      input.focus();
      return;
    }
    addButton.disabled = true;
    addButton.textContent = '読み込み中…';
    showAddResult('共有の今の中身を読み込んでいます（基準にします）…', '');
    try {
      const res = await send({ type: 'watch.add', text: input.value, mode: modeOf() });
      if (!res.ok) throw new Error(res.error);
      const r = res.data;
      const parts: string[] = [];
      if (r.added.length === 1)
        parts.push(`「${r.added[0].shareName}」を見張りに足しました（今ある ${r.added[0].files}件を基準にします）`);
      else if (r.added.length > 1) parts.push(`${r.added.length}件の共有を見張りに足しました`);
      else parts.push('足した共有はありません');
      if (r.already.length) parts.push(`もう見張っている ${r.already.length}件`);
      if (r.invalid.length) parts.push(`読めなかったURL ${r.invalid.length}件`);
      if (r.failed.length) parts.push(`開けなかった共有 ${r.failed.length}件（${r.failed[0].error}）`);
      const problem = r.invalid.length > 0 || r.failed.length > 0;
      showAddResult(parts.join('・'), problem ? 'ng' : 'ok');
      log('見張りに足す', r);
      // 足せなかったものだけ欄に残して、もう一度押せるようにする
      input.value = problem ? [...r.invalid, ...r.failed.map((f) => f.token)].join('\n') : '';
    } catch (e) {
      showAddResult(errorText(e), 'ng');
    } finally {
      addButton.disabled = false;
      addButton.textContent = '見張りに足す';
    }
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) addButton.click();
  });

  // ---------- 読み直し ----------
  async function check(tokens: string[], token?: string) {
    for (const t of tokens) {
      checking.add(t);
      lastResult.delete(t);
    }
    render();
    try {
      const res = await send({ type: 'watch.check', ...(token ? { token } : {}) });
      if (!res.ok) throw new Error(res.error);
      for (const r of res.data) {
        lastResult.set(
          r.token,
          r.error
            ? `読み直せませんでした: ${describeError(r.error)}`
            : r.fresh === 0
              ? `${clockText(Date.now(), Date.now())} に読み直しました。新着はありません`
              : r.added > 0
                ? `新着 ${r.fresh}件のうち ${r.added}件をキューに追加しました`
                : `新着 ${r.fresh}件を見つけました`,
        );
      }
    } catch (e) {
      onError(e);
    } finally {
      for (const t of tokens) checking.delete(t);
      render();
    }
  }
  checkAll.addEventListener('click', () => {
    if (!watches?.length) return;
    void check(watches.map((w) => w.token));
  });

  /** ボタンを押している間は無効にして、失敗は画面上部に出す */
  const act = (button: HTMLButtonElement, fn: () => Promise<void>) =>
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await fn();
      } catch (e) {
        onError(e);
      } finally {
        button.disabled = false;
      }
    });
  const must = async (p: Promise<{ ok: boolean; error?: string }>) => {
    const res = await p;
    if (!res.ok) throw new Error(res.error);
  };

  // ---------- 描画 ----------
  function rowSig(w: WatchedShare, now: number): string {
    return JSON.stringify([
      w.shareName,
      w.mode,
      w.knownIds.length,
      w.checkedAt,
      w.error,
      w.lastFound,
      w.pending.map((f) => f.id),
      nextCheckText(w, intervalHours * 3_600_000, now),
      checking.has(w.token),
      lastResult.get(w.token),
      armed.armed(`remove:${w.token}`),
    ]);
  }

  function renderRow(w: WatchedShare, now: number): HTMLLIElement {
    const li = el('li', 'watch');
    li.classList.toggle('has-new', w.pending.length > 0);
    li.classList.toggle('has-error', w.error !== undefined);

    // 見出し: 名前（共有ページへのリンク）と操作
    const head = el('div', 'watch-head');
    const name = el('a', 'watch-name', w.shareName);
    name.href = shareUrl(w.token);
    name.target = '_blank';
    name.rel = 'noopener noreferrer';
    name.title = `共有ページを開く（${w.token}）`;
    const actions = el('div', 'watch-actions');
    const select = modeSelect(w.mode, `「${w.shareName}」の新着の扱い`);
    select.dataset.focusKey = `mode:${w.token}`;
    select.addEventListener('change', async () => {
      select.disabled = true;
      try {
        await must(send({ type: 'watch.setMode', token: w.token, mode: select.value as WatchMode }));
      } catch (e) {
        select.value = w.mode;
        onError(e);
      } finally {
        select.disabled = false;
      }
    });
    const busy = checking.has(w.token);
    const checkButton = el('button', 'small', busy ? '読み直し中…' : 'いま読み直す');
    checkButton.type = 'button';
    checkButton.disabled = busy;
    checkButton.dataset.focusKey = `check:${w.token}`;
    checkButton.setAttribute('aria-label', `「${w.shareName}」をいま読み直す`);
    checkButton.addEventListener('click', () => void check([w.token], w.token));
    const removeKey = `remove:${w.token}`;
    const isArmed = armed.armed(removeKey);
    const removeButton = el('button', `small${isArmed ? ' armed' : ''}`, isArmed ? 'もう一度押すとやめます' : '見張りをやめる');
    removeButton.type = 'button';
    removeButton.dataset.focusKey = removeKey;
    removeButton.setAttribute(
      'aria-label',
      isArmed ? `もう一度押すと「${w.shareName}」の見張りをやめます` : `「${w.shareName}」の見張りをやめる`,
    );
    act(removeButton, async () => {
      if (!armed.press(removeKey)) return;
      await must(send({ type: 'watch.remove', token: w.token }));
    });
    actions.append(select, checkButton, removeButton);
    head.append(name, actions);
    li.append(head);

    // 状況: 基準の件数・最後に読んだ時刻・次の予定
    const meta = [`基準 ${w.knownIds.length}件`];
    if (w.checkedAt !== undefined) meta.push(`最後に読んだ ${clockText(w.checkedAt, now)}`);
    if (!busy && w.error === undefined) meta.push(nextCheckText(w, intervalHours * 3_600_000, now));
    li.append(el('div', 'watch-meta', meta.join('・')));
    if (w.lastFound) {
      li.append(
        el(
          'div',
          'watch-meta',
          `前回の新着: ${clockText(w.lastFound.at, now)} に ${w.lastFound.count}件（${formatBytes(w.lastFound.bytes)}）`,
        ),
      );
    }
    const result = lastResult.get(w.token);
    if (result && !w.error) li.append(el('div', 'watch-result', result));
    if (w.error !== undefined) {
      li.append(
        el(
          'div',
          'watch-error',
          `読み直せませんでした: ${describeError(w.error)}。${nextCheckText(w, intervalHours * 3_600_000, now)}`,
        ),
      );
    }

    // 「知らせるだけ」で見つけた新着
    if (w.pending.length > 0) {
      const box = el('div', 'watch-new');
      const bytes = w.pending.reduce((sum, f) => sum + (f.size ?? 0), 0);
      const top = el('div', 'spread');
      top.append(el('strong', '', `新着 ${w.pending.length}件（${formatBytes(bytes)}）`));
      const buttons = el('div', 'row');
      const add = el('button', 'small primary', 'キューに追加');
      add.type = 'button';
      add.dataset.focusKey = `addPending:${w.token}`;
      add.setAttribute('aria-label', `「${w.shareName}」の新着 ${w.pending.length}件をキューに追加`);
      act(add, async () => {
        const res = await send({ type: 'watch.addPending', token: w.token });
        if (!res.ok) throw new Error(res.error);
        const r = res.data;
        const skipped = r.alreadyQueued + r.sameContent;
        lastResult.set(
          w.token,
          `${r.added}件（${formatBytes(r.addedBytes)}）をキューに追加しました${skipped ? `（キューにある・同じ中身のため省いた ${skipped}件）` : ''}`,
        );
        render();
      });
      const dismiss = el('button', 'small', '見送る');
      dismiss.type = 'button';
      dismiss.dataset.focusKey = `dismiss:${w.token}`;
      dismiss.setAttribute('aria-label', `「${w.shareName}」の新着を見送る（キューに足さない）`);
      act(dismiss, () => must(send({ type: 'watch.dismiss', token: w.token })));
      buttons.append(add, dismiss);
      top.append(buttons);
      const files = el('ul', 'watch-new-files');
      for (const f of w.pending.slice(0, PENDING_SHOWN)) {
        const item = el('li');
        item.append(
          el('span', 'watch-file-name', [...f.folders, f.name].join(' / ')),
          el('span', 'watch-file-size', formatBytes(f.size)),
        );
        files.append(item);
      }
      box.append(top, files);
      if (w.pending.length > PENDING_SHOWN) box.append(el('div', 'watch-meta', `ほか ${w.pending.length - PENDING_SHOWN}件`));
      li.append(box);
    }
    return li;
  }

  function render() {
    $('watch-loading').hidden = watches !== null;
    $('watch-interval-text').textContent = `${intervalHours}時間`;
    const all = watches ?? [];
    $('watch-empty').hidden = watches === null || all.length > 0;
    checkAll.hidden = all.length === 0;
    checkAll.disabled = all.length > 0 && all.every((w) => checking.has(w.token));
    $('watch-list-title').textContent = all.length ? `見張っている共有（${all.length}）` : '見張っている共有';

    // タブの印: 「知らせるだけ」で見つけ、まだ選んでいない新着の数
    const pending = all.reduce((sum, w) => sum + w.pending.length, 0);
    const badge = $('tab-badge-watch');
    badge.hidden = pending === 0;
    badge.textContent = String(pending);
    badge.setAttribute('aria-label', `新着 ${pending}件`);

    // 作り直す行の中で選んでいた欄・ボタンを、作り直した後も選んだままにする
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.focusKey;
    const now = Date.now();
    reconcile(
      list,
      all.map((w) => ({ key: w.token, sig: rowSig(w, now), render: () => renderRow(w, now) })),
    );
    if (focused && !list.contains(document.activeElement)) {
      list.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focused)}"]`)?.focus();
    }
  }

  // ---------- データの受け取り ----------
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[WATCHES_KEY]) {
      watches = normalizeWatches(changes[WATCHES_KEY].newValue);
      render();
    }
    if (changes[SETTINGS_KEY]) {
      intervalHours = normalizeSettings(changes[SETTINGS_KEY].newValue).watchIntervalHours;
      render();
    }
  });
  chrome.storage.local.get([WATCHES_KEY, SETTINGS_KEY]).then((stored) => {
    watches = normalizeWatches(stored[WATCHES_KEY]);
    intervalHours = normalizeSettings(stored[SETTINGS_KEY]).watchIntervalHours;
    render();
  });
  // 「次は ○時ごろ」を進めるため、1分ごとに描き直す（変わった行だけ作り直す）
  setInterval(render, 60_000);
}
