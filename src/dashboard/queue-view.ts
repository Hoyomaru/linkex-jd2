import { formatBytes, formatEta, formatSpeed, percent } from '../shared/format';
import { send, type JdLive } from '../shared/messages';
import {
  ENGINE_KEY,
  EVENTS_KEY,
  GROUP_LABELS,
  GROUP_OF,
  QUEUE_KEY,
  STATE_LABELS,
  summarizeQueue,
  type EngineState,
  type EventEntry,
  type QueueGroup,
  type QueueItem,
} from '../shared/queue';
import type { TrafficInfo } from '../shared/estimate';
import { bytesText, countText, etaText, leftText, overviewOf, percentHtml, renderEstimate, setBar } from '../ui/summary';
import { engineView, pollJd, toProgressMap, type LiveProgress } from '../ui/live';
import { ArmedKeys, secondPress } from '../ui/confirm';
import { downloadText } from '../ui/download';
import { el, meter, reconcile } from '../ui/dom';
import { createDisclosure, type Disclosure } from '../ui/disclosure';
import { fileStamp, formatEventsText } from '../shared/records-io';
import { IN_STORAGE_STATES } from '../shared/scheduler';
import { errorText } from '../shared/error-text';
import { normalizeWatches, WATCHES_KEY } from '../shared/share-watch';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Filter = 'all' | QueueGroup;
const FILTERS: Filter[] = ['all', 'active', 'waiting', 'error', 'done', 'skipped'];
/** 一覧の中での並び順。動いているもの・失敗を上に出す */
const ORDER: Record<QueueGroup, number> = { active: 0, error: 1, waiting: 2, done: 3, skipped: 4 };
/** 1つの共有の中で、最初に表示する件数（多すぎると重くなるため） */
const PAGE_SIZE = 100;

export function setupQueueView(log: (label: string, value?: unknown) => void) {
  let items: QueueItem[] = [];
  let engine: EngineState | undefined;
  let events: EventEntry[] = [];
  let progress = new Map<string, LiveProgress>();
  let traffic: TrafficInfo | null = null;
  /** 見張っている共有のトークン（共有の見出しに「見張り中」を出す） */
  let watched = new Set<string>();
  let filter: Filter = 'all';
  let search = '';
  let eventLevel: 'all' | 'problem' = 'all';
  /** 共有ごとの開閉（利用者が開け閉めしたものだけ覚える。覚えていなければ、終わっていない共有を開く） */
  const openState = new Map<string, boolean>();
  /** 検索している間の開閉（検索中は全部開いて出す。検索の文字を変えたら忘れる） */
  const searchOpen = new Map<string, boolean>();
  /** 共有ごとの表示件数 */
  const limits = new Map<string, number>();
  /** ダウンロード中の行。速度などをその場で書き換えるために持っておく */
  let liveRows = new Map<string, { bar: HTMLDivElement; text: HTMLDivElement }>();
  /** 行の要素 → ダウンロード中の表示の部品（使い回した行からも liveRows を作り直せるように） */
  const liveOfRow = new WeakMap<HTMLElement, { jdId: string; bar: HTMLDivElement; text: HTMLDivElement }>();
  /** 共有の要素 → 開閉の部品 */
  const groupOf = new WeakMap<HTMLElement, Disclosure>();

  /** 画面上部のお知らせ（失敗したときに出す。閉じるまで残す） */
  const notice = $('notice');
  const showNotice = (text: string) => {
    $('notice-text').textContent = text;
    notice.hidden = false;
  };
  $('notice-close').addEventListener('click', () => (notice.hidden = true));

  /**
   * ボタンを押している間は無効にして、例外は画面とログに出す。
   * confirm を渡すと2回押して確定にする（取り消せない操作・まとめて消す操作）
   */
  const run = (button: HTMLButtonElement, fn: () => Promise<void>, opts: { confirm?: string } = {}) =>
    button.addEventListener('click', async () => {
      if (opts.confirm && !secondPress(button, opts.confirm)) return;
      button.disabled = true;
      try {
        await fn();
      } catch (e) {
        log(`エラー: ${errorText(e)}`);
        showNotice(`うまくいきませんでした: ${errorText(e)}`);
      } finally {
        button.disabled = false;
      }
    });
  /** 描き直すたびに作り直すボタンの「確認待ち」を覚えておく */
  const armedKeys = new ArmedKeys(() => scheduleRender(0));

  const must = async (p: Promise<{ ok: boolean; error?: string }>) => {
    const res = await p;
    if (!res.ok) throw new Error(res.error);
  };

  // ---------- 追加 ----------
  const addButton = $<HTMLButtonElement>('queue-add');
  const addResult = $('add-result');
  const showAddResult = (text: string, kind: '' | 'ok' | 'ng') => {
    addResult.textContent = text;
    addResult.className = `add-result ${kind}`;
  };
  addButton.addEventListener('click', async () => {
    const input = $<HTMLTextAreaElement>('queue-input');
    if (!input.value.trim()) {
      showAddResult('共有URLを貼り付けてください', 'ng');
      input.focus();
      return;
    }
    addButton.disabled = true;
    addButton.textContent = '読み込み中…';
    showAddResult('共有の中身を読み込んでいます…', '');
    try {
      const res = await send({ type: 'queue.add', text: input.value });
      if (!res.ok) throw new Error(res.error);
      const r = res.data;
      const parts = [r.added ? `${r.added}件（${formatBytes(r.addedBytes)}）を追加しました` : '追加はありません'];
      if (r.alreadyQueued) parts.push(`すでにあった ${r.alreadyQueued}件`);
      if (r.sameContent) parts.push(`同じ中身のため省いた ${r.sameContent}件`);
      if (r.invalid.length) parts.push(`読めなかったURL ${r.invalid.length}件`);
      if (r.failed.length) parts.push(`開けなかった共有 ${r.failed.length}件（${r.failed[0].error}）`);
      // 大きすぎて読み切れなかった共有は、読めた分だけ追加している
      if (r.incomplete.length) parts.push(r.incomplete[0].text);
      if (r.added > 0 && $<HTMLInputElement>('add-autostart').checked && engine?.paused !== false) {
        const started = await send({ type: 'queue.start' });
        parts.push(started.ok ? '処理を開始しました' : `開始できませんでした: ${started.error}`);
      }
      const problem = r.invalid.length > 0 || r.failed.length > 0 || r.incomplete.length > 0;
      showAddResult(parts.join('・'), problem ? 'ng' : 'ok');
      log(`キューに追加（${(r.elapsedMs / 1000).toFixed(1)}秒）`, r);
      if (!problem) {
        input.value = '';
      } else {
        // 失敗したURLだけを欄に残して、もう一度押せるようにする
        input.value = [...r.invalid, ...r.failed.map((f) => f.token)].join('\n');
      }
    } catch (e) {
      showAddResult(errorText(e), 'ng');
    } finally {
      addButton.disabled = false;
      addButton.textContent = 'キューに追加';
    }
  });
  $('queue-input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) addButton.click();
  });

  // ---------- 開始・一時停止 ----------
  const toggle = $<HTMLButtonElement>('engine-toggle');
  run(toggle, () => must(send({ type: engine?.paused === false ? 'queue.pause' : 'queue.start' })));

  // ---------- 絞り込み ----------
  $('queue-search').addEventListener('input', (ev) => {
    search = (ev.target as HTMLInputElement).value.trim().toLowerCase();
    searchOpen.clear();
    scheduleRender(0);
  });
  run($('retry-failed'), () => must(send({ type: 'queue.retryFailed' })));
  run($('queue-clear'), () => must(send({ type: 'queue.clearFinished' })), { confirm: 'もう一度押すと外します' });

  // ---------- 処理ログ ----------
  run($('events-clear'), () => must(send({ type: 'events.clear' })), { confirm: 'もう一度押すと消します' });
  $('events-export').addEventListener('click', () => {
    // 絞り込みに関係なく、残っている全部を書き出す
    downloadText(`linkex-jd2-log-${fileStamp(Date.now())}.txt`, formatEventsText(events));
  });
  for (const chip of document.querySelectorAll<HTMLButtonElement>('#event-filters .chip')) {
    chip.addEventListener('click', () => {
      eventLevel = chip.dataset.level as 'all' | 'problem';
      document.querySelectorAll('#event-filters .chip').forEach((c) => {
        c.classList.toggle('active', c === chip);
        c.setAttribute('aria-pressed', String(c === chip));
      });
      renderEvents();
    });
  }

  // ---------- データの受け取り ----------
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[QUEUE_KEY]) {
      items = (changes[QUEUE_KEY].newValue as QueueItem[] | undefined) ?? [];
      scheduleRender();
    }
    if (changes[ENGINE_KEY]) {
      engine = changes[ENGINE_KEY].newValue as EngineState | undefined;
      renderEngine();
    }
    if (changes[EVENTS_KEY]) {
      events = (changes[EVENTS_KEY].newValue as EventEntry[] | undefined) ?? [];
      renderEvents();
    }
    if (changes[WATCHES_KEY]) {
      watched = new Set(normalizeWatches(changes[WATCHES_KEY].newValue).map((w) => w.token));
      scheduleRender();
    }
  });
  chrome.storage.local.get([QUEUE_KEY, ENGINE_KEY, EVENTS_KEY, WATCHES_KEY]).then((stored) => {
    items = (stored[QUEUE_KEY] as QueueItem[] | undefined) ?? [];
    watched = new Set(normalizeWatches(stored[WATCHES_KEY]).map((w) => w.token));
    engine = stored[ENGINE_KEY] as EngineState | undefined;
    events = (stored[EVENTS_KEY] as EventEntry[] | undefined) ?? [];
    render();
    renderEngine();
    renderEvents();
  });

  pollJd((live, error) => {
    renderJd(live, error);
    progress = toProgressMap(live);
    updateLive();
    renderOverview();
  });

  // ---------- 描画 ----------
  /** 見えていないあいだに変わって、まだ描いていない */
  let queueStale = false;
  let eventsStale = false;
  /** そのタブ（data-page）が見えていないか。ブラウザのタブが裏にあるときも見えていない */
  const pageHidden = (page: string) =>
    document.hidden || (document.querySelector<HTMLElement>(`[data-page="${page}"]`)?.hidden ?? false);
  const renderIfStale = () => {
    if (queueStale && !pageHidden('queue')) render();
    if (eventsStale && !pageHidden('log')) renderEvents();
  };
  // タブの切り替え（dashboard.ts が hashchange で data-page の hidden を切り替えた後）と、ブラウザのタブが表に出たとき
  window.addEventListener('hashchange', () => setTimeout(renderIfStale, 0));
  document.addEventListener('visibilitychange', renderIfStale);

  let renderTimer: ReturnType<typeof setTimeout> | undefined;
  /** 何度も続けて変わるので、まとめて描き直す */
  function scheduleRender(delay = 200) {
    if (renderTimer !== undefined) {
      if (delay > 0) return;
      clearTimeout(renderTimer);
    }
    renderTimer = setTimeout(() => {
      renderTimer = undefined;
      render();
    }, delay);
  }

  function renderJd(live: JdLive | null, error?: string) {
    const dot = $('m-jd-dot');
    if (live) {
      dot.className = 'dot ok';
      $('m-jd').textContent = live.active.length ? `接続中・${live.active.length}件実行中` : '接続中';
      $('m-jd').title = '';
      $('m-speed').textContent = formatSpeed(live.downloadSpeed);
    } else {
      dot.className = 'dot ng';
      $('m-jd').textContent = '接続できません';
      $('m-jd').title = error ?? '';
      $('m-speed').textContent = '-';
    }
  }

  function renderEngine() {
    const pill = $('engine-pill');
    const view = engineView(engine, items);
    pill.textContent = view.pill;
    pill.className = `pill ${view.tone}`;
    $('engine-message').textContent = view.message;
    $('engine-message').classList.toggle('full-text', view.wrap);
    $('engine-message').classList.toggle('ng', view.tone === 'error');
    $('engine-message').title = view.message;
    toggle.textContent = view.paused ? '開始' : '一時停止';
    toggle.className = view.paused ? 'primary toggle' : 'toggle pause';
    toggle.dataset.icon = view.paused ? 'play' : 'pause';
  }

  function renderOverview() {
    const s = overviewOf(items, progress);

    const empty = s.total === 0;
    $('ov-tiles').hidden = empty;
    if (empty) {
      $('ov-percent').textContent = '-';
      $('ov-count').textContent = 'キューは空です';
      $('ov-bytes').textContent = '';
      setBar($('ov-bar'), 0, '全体の進み具合');
    } else {
      const extra = [s.counts.skipped ? `省略 ${s.counts.skipped}` : '', s.counts.error ? `失敗 ${s.counts.error}` : ''].filter(
        Boolean,
      );
      $('ov-percent').innerHTML = percentHtml(s);
      $('ov-count').textContent = `${countText(s)}${extra.length ? `（${extra.join('・')}）` : ''}`;
      $('ov-bytes').textContent = bytesText(s);
      setBar($('ov-bar'), s.pct, '全体の進み具合');
      // 専用ページは、何件分の速度かも添える
      $('ov-speed').textContent = s.downloading ? `${s.downloading}件・${formatSpeed(s.speed)}` : '-';
      $('ov-left').textContent = leftText(s);
      $('ov-eta').textContent = etaText(s);
    }

    renderEstimate({ box: $('ov-estimate'), headline: $('ov-est-headline'), traffic: $('ov-est-traffic') }, items, s, traffic);

    const badge = $('tab-badge-error');
    badge.hidden = s.counts.error === 0;
    badge.textContent = String(s.counts.error);
    badge.setAttribute('aria-label', `失敗 ${s.counts.error}件`);
    const retry = $<HTMLButtonElement>('retry-failed');
    retry.hidden = s.counts.error === 0;
    retry.textContent = `失敗 ${s.counts.error}件をすべて再試行`;
    return s;
  }

  function renderFilters(counts: Record<QueueGroup, number>, total: number) {
    const box = $('filters');
    // 処理中は何度も描き直すので、札を選んでいた（キーボードで動いていた）ら、描き直した後も同じ札に戻す
    const active = document.activeElement as HTMLElement | null;
    const focused = active && box.contains(active) ? active.dataset.focusKey : undefined;
    box.replaceChildren(
      ...FILTERS.map((f) => {
        const n = f === 'all' ? total : counts[f];
        const chip = el('button', `chip${filter === f ? ' active' : ''}`, f === 'all' ? 'すべて' : GROUP_LABELS[f]);
        // 選ばれているかを、色だけでなく読み上げでも伝える
        chip.setAttribute('aria-pressed', String(filter === f));
        chip.dataset.focusKey = `filter:${f}`;
        chip.append(el('span', 'n', String(n)));
        chip.addEventListener('click', () => {
          filter = f;
          scheduleRender(0);
        });
        return chip;
      }),
    );
    if (focused) box.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }

  function render() {
    const s = renderOverview();
    // 一覧は件数が多いと作り直しが重いので、見えていないあいだは後回しにし、見えたときに1回描く
    if (pageHidden('queue')) {
      queueStale = true;
      return;
    }
    queueStale = false;
    renderFilters(s.counts, s.total);

    // 共有ごとにまとめる（「先に落とす」を付けた共有を上に。ほかはキューに入った順）
    const groups = new Map<string, QueueItem[]>();
    for (const item of items) {
      const list = groups.get(item.shareToken);
      if (list) list.push(item);
      else groups.set(item.shareToken, [item]);
    }
    const priorityOf = (list: QueueItem[]) => list.reduce((m, i) => Math.max(m, i.priority ?? 0), 0);
    const ordered = [...groups].sort((a, b) => priorityOf(b[1]) - priorityOf(a[1]));

    const visible: { token: string; all: QueueItem[]; shown: QueueItem[] }[] = [];
    for (const [token, all] of ordered) {
      const shown = all
        .filter((i) => (filter === 'all' || GROUP_OF[i.state] === filter) && matches(i))
        .sort((a, b) => ORDER[GROUP_OF[a.state]] - ORDER[GROUP_OF[b.state]]);
      if (shown.length > 0) visible.push({ token, all, shown });
    }
    // 変わったところだけ描き直す（共有の入れ物は使い回し、行は中身が変わったものだけ作り直す）。
    // 作り直した行の中のボタンを選んでいたら、作り直した後も同じボタンを選んだままにする
    const focusKey = focusedKey();
    liveRows = new Map();
    const nodes = reconcile(
      $('queue-groups'),
      visible.map(({ token }) => ({ key: token, sig: 'group', render: () => newGroup(token) })),
    );
    for (const [i, g] of visible.entries()) fillGroup(nodes[i], g.token, g.all, g.shown);
    if (focusKey && !focusedKey()) restoreFocus(focusKey);

    const empty = $('queue-empty');
    empty.hidden = visible.length > 0;
    empty.textContent =
      items.length === 0
        ? 'キューは空です。上の欄に共有URLを貼るか、共有ページのパネルから追加してください。'
        : '条件に合うファイルはありません。';
    updateLive();
  }

  /** 一覧の中で選ばれている（フォーカスのある）要素の目印 */
  function focusedKey(): string | undefined {
    const active = document.activeElement as HTMLElement | null;
    return active && $('queue-groups').contains(active) ? active.dataset.focusKey : undefined;
  }

  /** 作り直した一覧の中で、同じ目印の要素を選び直す（その件が外されていれば何もしない） */
  function restoreFocus(key: string | undefined) {
    if (!key) return;
    const target = $('queue-groups').querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`);
    target?.focus({ preventScroll: true });
  }

  function matches(item: QueueItem): boolean {
    if (!search) return true;
    return item.name.toLowerCase().includes(search) || item.relDir.toLowerCase().includes(search);
  }

  /** 共有の入れ物を作る（中身は fillGroup で入れる） */
  function newGroup(token: string): HTMLElement {
    const d = createDisclosure('group', false, (open) => {
      // 利用者が開け閉めしたときだけ覚える（検索中は、検索している間だけ覚える）
      (search ? searchOpen : openState).set(token, open);
      scheduleRender(0);
    });
    d.button.dataset.focusKey = `group:${token}`;
    groupOf.set(d.root, d);
    return d.root;
  }

  /** 共有の見出し・操作・中身を、今のキューに合わせる */
  function fillGroup(root: HTMLElement, token: string, all: QueueItem[], shown: QueueItem[]) {
    const d = groupOf.get(root)!;
    const s = summarizeQueue(all);
    const unfinished = s.counts.active + s.counts.waiting + s.counts.error > 0;
    const open = search ? (searchOpen.get(token) ?? true) : (openState.get(token) ?? unfinished);
    d.setOpen(open);

    const shareName = all[0].shareName || token;
    const prioritized = all.some((i) => i.priority);
    const waitingIds = all.filter((i) => GROUP_OF[i.state] === 'waiting').map((i) => i.id);
    const waitKey = `wait:${token}`;
    const armed = armedKeys.armed(waitKey);
    const doneTarget = s.total - s.counts.skipped;

    // 見出し: 変わったときだけ作り直す
    const headSig = JSON.stringify([shareName, prioritized, s.counts, s.bytesTotal]);
    if (d.button.dataset.sig !== headSig) {
      d.button.dataset.sig = headSig;
      const name = el('span', 'group-name', shareName);
      name.title = `${all[0].shareName}（${token}）`;
      if (prioritized) name.prepend(el('span', 'group-priority', '優先'));
      const stats = [`完了 ${s.counts.done} / ${doneTarget}`];
      if (s.counts.active) stats.push(`処理中 ${s.counts.active}`);
      if (s.counts.error) stats.push(`失敗 ${s.counts.error}`);
      if (s.counts.skipped) stats.push(`省略 ${s.counts.skipped}`);
      stats.push(formatBytes(s.bytesTotal));
      const bar = meter('meter group-meter', percent(s.counts.done, doneTarget), `${shareName} の完了した件数`);
      d.button.replaceChildren(name, el('span', 'group-stats', stats.join('・')), bar.meter);
    }

    // 操作: 見出しのボタンの外に並べる（開閉のボタンの中にボタンを入れない）
    reconcile(d.actions, [
      ...(s.counts.error
        ? [
            {
              key: 'retry',
              sig: String(s.counts.error),
              render: () => {
                const b = el('button', 'small', `失敗 ${s.counts.error}件を再試行`);
                b.type = 'button';
                b.dataset.focusKey = `retryFailed:${token}`;
                run(b, () => must(send({ type: 'queue.retryFailed', token })));
                return b;
              },
            },
          ]
        : []),
      // まだ始まっていない件があるうちは、この共有を先に落とせる
      ...(waitingIds.length || prioritized
        ? [
            {
              key: 'priority',
              sig: String(prioritized),
              render: () => {
                const b = el('button', 'small', prioritized ? '優先を外す' : '先に落とす');
                b.type = 'button';
                b.title = prioritized
                  ? 'キューに入った順に戻します'
                  : 'この共有の待ちの件を、ほかの共有より先に始めます（処理中の件はそのまま続けます）';
                b.dataset.focusKey = `priority:${token}`;
                run(b, () => must(send({ type: 'queue.prioritize', token, on: !prioritized })));
                return b;
              },
            },
          ]
        : []),
      // 作者があとから足すファイルを拾えるよう、共有を見張れる（見張っていれば「見張り」タブへ）
      {
        key: 'watch',
        sig: String(watched.has(token)),
        render: () => {
          if (watched.has(token)) {
            const a = el('a', 'group-watched', '見張り中');
            a.href = '#watch';
            a.title = '新しく足されたファイルを見張っています（「見張り」タブで扱いを変えられます）';
            a.dataset.focusKey = `watch:${token}`;
            return a;
          }
          const b = el('button', 'small', '見張る');
          b.type = 'button';
          b.title = '今の中身を基準に、これから足されたファイルを見張ります（扱いは「見張り」タブで変えられます）';
          b.setAttribute('aria-label', `「${shareName}」を見張る`);
          b.dataset.focusKey = `watch:${token}`;
          run(b, async () => {
            b.textContent = '読み込み中…';
            const res = await send({ type: 'watch.add', text: token });
            b.textContent = '見張る';
            if (!res.ok) throw new Error(res.error);
            if (res.data.failed.length) throw new Error(res.data.failed[0].error);
          });
          return b;
        },
      },
      ...(waitingIds.length
        ? [
            {
              key: 'wait',
              sig: `${waitingIds.join(',')}|${armed}`,
              render: () => {
                const b = el(
                  'button',
                  `small${armed ? ' armed' : ''}`,
                  armed ? `もう一度押すと ${waitingIds.length}件を外します` : `待ち ${waitingIds.length}件を外す`,
                );
                b.type = 'button';
                b.dataset.focusKey = waitKey;
                run(b, async () => {
                  if (!armedKeys.press(waitKey)) return;
                  await must(send({ type: 'queue.removeMany', ids: waitingIds }));
                });
                return b;
              },
            },
          ]
        : []),
    ]);

    // 中身: 閉じている共有は作らない（件数が多いときに軽くするため）
    if (!open) {
      d.body.replaceChildren();
      return;
    }
    const limit = limits.get(token) ?? PAGE_SIZE;
    let list = d.body.querySelector<HTMLUListElement>(':scope > ul.items');
    if (!list) {
      list = el('ul', 'items');
      d.body.replaceChildren(list);
    }
    const rows = reconcile(
      list,
      shown.slice(0, limit).map((item) => ({ key: item.id, sig: rowSig(item), render: () => renderItem(item) })),
    );
    for (const row of rows) {
      const live = liveOfRow.get(row);
      if (live) liveRows.set(live.jdId, live);
    }
    d.body.querySelector(':scope > .more')?.remove();
    if (shown.length > limit) {
      const more = el('button', 'more', `さらに表示（残り ${shown.length - limit}件）`);
      more.type = 'button';
      more.dataset.focusKey = `more:${token}`;
      more.addEventListener('click', () => {
        limits.set(token, limit + PAGE_SIZE * 2);
        scheduleRender(0);
      });
      d.body.append(more);
    }
  }

  /**
   * 行の中身の印。これが変わったときだけ行を作り直す。
   * ダウンロードの進み具合は JD2 から取って updateLive で書き換えるので、印には入れない
   */
  function rowSig(item: QueueItem): string {
    return JSON.stringify([
      item.state,
      item.note,
      item.error,
      item.name,
      item.relDir,
      item.outName,
      item.size,
      item.destFileId,
      item.jdId,
    ]);
  }

  function renderItem(item: QueueItem): HTMLLIElement {
    const group = GROUP_OF[item.state];
    const li = el('li', 'item');

    const name = el('div', 'name', item.name);
    name.append(el('div', 'sub', `${item.relDir}\\${item.outName}`));
    if (item.error && item.state !== 'done') name.append(el('div', 'err', item.error));

    const size = el('div', 'size', formatBytes(item.size));

    const state = el('div', `state st-${group}`);
    state.append(el('div', '', STATE_LABELS[item.state] + (item.note ? `（${item.note}）` : '')));
    if (item.state === 'downloading') {
      // JD2から取れるまでは、保存してある値で出しておく
      const bar = meter(
        'meter info',
        percent(item.completedLength ?? 0, item.totalLength ?? item.size ?? 0),
        `${item.name} のダウンロード`,
      );
      const text = el('div', 'live');
      state.append(bar.meter, text);
      if (item.jdId) liveOfRow.set(li, { jdId: item.jdId, bar: bar.bar, text });
    }

    const actions = el('div', 'actions');
    if (item.state === 'error' || item.state === 'skipped') {
      const b = el('button', 'small', item.state === 'skipped' ? 'もう一度ダウンロード' : '再試行');
      b.type = 'button';
      b.setAttribute('aria-label', `${item.name} を${item.state === 'skipped' ? 'もう一度ダウンロード' : '再試行'}`);
      b.dataset.focusKey = `retry:${item.id}`;
      // 自分のストレージにコピーが残ったまま止まった件は、コピーを消してからやり直す（処理を開始しているときに消す）
      if (item.destFileId) b.title = '残っているコピーを削除してから、最初からやり直します（処理中に削除します）';
      run(b, () => must(send({ type: 'queue.retry', id: item.id })));
      actions.append(b);
    }
    if (!IN_STORAGE_STATES.includes(item.state)) {
      const b = el('button', 'small', '外す');
      b.type = 'button';
      b.setAttribute('aria-label', `${item.name} を一覧から外す`);
      b.dataset.focusKey = `remove:${item.id}`;
      b.title =
        item.state === 'downloading'
          ? '一覧から外します（JD2のダウンロードは続きます）'
          : item.destFileId
            ? '残っているコピーを削除してから一覧から外します（処理中に削除します）'
            : '一覧から外します';
      run(b, () => must(send({ type: 'queue.remove', id: item.id })));
      actions.append(b);
    }

    li.append(name, size, state, actions);
    return li;
  }

  /** ダウンロード中の行の進み具合・速度・残り時間を書き換える */
  function updateLive() {
    for (const [jdId, row] of liveRows) {
      const p = progress.get(jdId);
      if (!p) continue;
      const pct = percent(p.completed, p.total);
      setBar(row.bar, pct);
      row.text.textContent = `${pct.toFixed(1)}%・${formatSpeed(p.speed)}・残り ${formatEta(p.total - p.completed, p.speed)}`;
    }
  }

  function renderEvents() {
    // 処理ログも、見えていないあいだは描かない（処理中はログが増えるたびに最大300件を作り直すため）
    if (pageHidden('log')) {
      eventsStale = true;
      return;
    }
    eventsStale = false;
    const list = $('events');
    const shown = eventLevel === 'all' ? events : events.filter((e) => e.level !== 'info');
    if (shown.length === 0) {
      list.replaceChildren(el('li', 'muted', events.length ? '警告・エラーはありません' : 'まだ記録はありません'));
      return;
    }
    list.replaceChildren(
      ...shown.map((ev) => {
        const li = el('li', ev.level);
        const time = el('time');
        const d = new Date(ev.at);
        time.textContent = `${d.toLocaleDateString()} ${d.toLocaleTimeString()}`;
        // 注意とエラーは、色だけでなく文字でも分かるようにする
        const label = ev.level === 'warn' ? '注意' : ev.level === 'error' ? 'エラー' : '';
        li.append(time, ...(label ? [el('span', 'level', label)] : []), el('span', '', ev.message));
        return li;
      }),
    );
  }

  return {
    /** 画面上部のお知らせに出す（どのタブを見ていても見える） */
    showNotice,
    /** 転送量が取れたら見積もりに使う */
    setTraffic(t: TrafficInfo | null) {
      traffic = t;
      renderOverview();
    },
  };
}
