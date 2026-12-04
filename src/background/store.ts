import {
  ENGINE_KEY,
  EVENTS_KEY,
  HASHES_KEY,
  MAX_EVENTS,
  QUEUE_KEY,
  type EngineState,
  type EventEntry,
  type QueueItem,
} from '../shared/queue';
import { createSerial, settle } from '../shared/async';
import { createGroupCommit } from '../shared/group-commit';
import { errorText } from '../shared/error-text';
import { resetSince } from '../shared/item-transitions';
import { sameStage } from '../shared/scheduler';
import { mergeHashes, type HashRecords } from '../shared/records-io';

// 処理ログ。新しいものを先頭に、最大 MAX_EVENTS 件まで残す
const eventSerial = createSerial();
export function logEvent(level: EventEntry['level'], message: string): Promise<void> {
  return logEvents([[level, message]]);
}

/** 待たずに処理ログを書く（書けなくても処理は止めない。書けなかったことはコンソールに出す） */
export function logLater(level: EventEntry['level'], message: string): void {
  settle(logEvent(level, message), (e) => console.warn('処理ログを書けませんでした', message, e));
}

/**
 * 待たずに走らせる処理。失敗したら「what に失敗しました」と処理ログに残す
 * （拾わないと Service Worker のコンソールに出るだけで、原因を追えない）
 */
export function inBackground(what: string, p: Promise<unknown>): void {
  settle(p, (e) => {
    logLater('warn', `${what}に失敗しました: ${errorText(e)}`);
  });
}

/**
 * 処理ログに何件かまとめて書く（並べた順に書いたことにする）。
 * ログは書くたびに全体を読み書きし、専用ページも描き直すので、まとまって出るものは1回で書く
 */
export function logEvents(entries: [EventEntry['level'], string][]): Promise<void> {
  if (entries.length === 0) return Promise.resolve();
  const run = async () => {
    const stored = await chrome.storage.local.get(EVENTS_KEY);
    const events = (stored[EVENTS_KEY] as EventEntry[] | undefined) ?? [];
    const at = Date.now();
    // 新しいものが先頭なので、後に並べたものほど前に置く
    events.unshift(...entries.map(([level, message]) => ({ at, level, message })).reverse());
    await chrome.storage.local.set({ [EVENTS_KEY]: events.slice(0, MAX_EVENTS) });
  };
  return eventSerial(run);
}

export async function clearEvents(): Promise<void> {
  await chrome.storage.local.set({ [EVENTS_KEY]: [] });
}

/**
 * キューの中身を Service Worker の中に持っておく（指示役は毎秒、担当は段階ごとに読むため）。
 * キューを書き換えるのはこのファイルの mutateQueue だけなので、ここで書いた内容が常に最新になる
 * （画面は storage を読み、onChanged で変化を受け取る）。Service Worker が起き直したら storage から読み直す
 */
let queueCache: QueueItem[] | null = null;

async function loadQueue(): Promise<QueueItem[]> {
  if (queueCache) return queueCache;
  const stored = await chrome.storage.local.get(QUEUE_KEY);
  // 読んでいるあいだに書き込みが済んでいれば、そちらが新しい
  queueCache ??= (stored[QUEUE_KEY] as QueueItem[] | undefined) ?? [];
  return queueCache;
}

/** キューの写しを返す（書き換えても保存されない。書き換えは mutateQueue で） */
export async function readQueue(): Promise<QueueItem[]> {
  return structuredClone(await loadQueue());
}

/** キューが書き換わるのを待つ（指示役が、待っている間に足された件・外された件にすぐ気づくため） */
function signal() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
let queueChanged = signal();
export function nextQueueChange(): Promise<void> {
  return queueChanged.promise;
}

/**
 * キューの書き換えは頼まれた順に1本ずつ当て（同時に書き換えて内容が消えるのを防ぐ）、保存はまとめて行う。
 * 保存している間に頼まれた書き換えは、次の1回の保存にまとめる（キュー全体の保存は重いため）。
 * 写しを書き換えて、保存できてから入れ替える（保存に失敗したら、持っている中身も元のまま）
 */
const commitQueue = createGroupCommit<QueueItem[]>({
  load: loadQueue,
  save: (items) => chrome.storage.local.set({ [QUEUE_KEY]: items }),
  commit: (items) => {
    queueCache = items;
    const changed = queueChanged;
    queueChanged = signal();
    changed.resolve();
  },
});

export function mutateQueue<T>(fn: (items: QueueItem[]) => T): Promise<T> {
  return commitQueue(fn);
}

export function updateItem(id: string, patch: Partial<QueueItem>): Promise<QueueItem | null> {
  return mutateQueue((items) => {
    const item = items.find((i) => i.id === id);
    if (!item) return null;
    Object.assign(item, patch, { updatedAt: Date.now() });
    return { ...item };
  });
}

/**
 * 書く直前の件を見て、書く中身を決めてから書く（読んでから書くまでの間に、ほかの処理に書き換えられないように）。
 * fn が null を返したら書かない。書いた後の件（書かなければ null）を返す
 */
export function updateWith(id: string, fn: (current: QueueItem) => Partial<QueueItem> | null): Promise<QueueItem | null> {
  return mutateQueue((items) => {
    const item = items.find((i) => i.id === id);
    if (!item) return null;
    const patch = fn(item);
    if (!patch) return null;
    Object.assign(item, patch, { updatedAt: Date.now() });
    return { ...item };
  });
}

/**
 * 件が snapshot と同じ段階のままなら patch を書いて true。ほかの処理（切り替えの片付け・キューから外す）で
 * 書き換えられていたら書かずに false（古い件の続きとして書くと、片付けた結果を上書きしてしまう）。
 * 段階の途中で担当自身が書き換える件（保存を始めた後の失敗など）には updateIfNotReset を使う
 */
export async function updateIfSameStage(snapshot: QueueItem, patch: Partial<QueueItem>): Promise<boolean> {
  return (await updateWith(snapshot.id, (current) => (sameStage(snapshot, current) ? patch : null))) !== null;
}

/**
 * 担当が段階を始めた後に、担当の外から戻されて（切り替えの片付け）・外されていなければ patch を書く。
 * 担当自身の書き込み（保存を始めたなど）では止めない。書いた後の件（書かなければ null）を返す
 */
export function updateIfNotReset(snapshot: QueueItem, patch: Partial<QueueItem>): Promise<QueueItem | null> {
  return updateWith(snapshot.id, (current) => (resetSince(snapshot, current) ? null : patch));
}

/** 複数の件をまとめて1回で書き換える（キュー全体の書き込みは重いため） */
export function updateItems(
  patches: Map<string, Partial<QueueItem>>,
  /** 書き換える直前の状態で確かめる条件（読んでから書くまでに別の操作で変わっていたら書かない） */
  when: (item: QueueItem) => boolean = () => true,
): Promise<void> {
  if (patches.size === 0) return Promise.resolve();
  return mutateQueue((items) => {
    const now = Date.now();
    for (const item of items) {
      const patch = patches.get(item.id);
      if (patch && when(item)) Object.assign(item, patch, { updatedAt: now });
    }
  });
}

export async function readEngine(): Promise<EngineState> {
  const stored = await chrome.storage.local.get(ENGINE_KEY);
  return (stored[ENGINE_KEY] as EngineState | undefined) ?? { paused: true, message: '停止中', updatedAt: Date.now() };
}

/** 全体の状態が書き換わるのを待つ（指示役が、待っている間の一時停止・開始にすぐ気づくため） */
let engineChanged = signal();
export function nextEngineChange(): Promise<void> {
  return engineChanged.promise;
}

// 全体の状態の書き換えも1本にまとめる。
// 読んでから書くまでの間に別の書き換え（一時停止など）が入ると、古い値で上書きして消してしまうため
const engineSerial = createSerial();
export function writeEngine(
  patch: Partial<EngineState>,
  /** 書く直前の状態で確かめる条件。合わなければ書かない（止まった後に、止まる前の状況で上書きしないため） */
  when: (current: EngineState) => boolean = () => true,
): Promise<EngineState> {
  const run = async () => {
    const current = await readEngine();
    if (!when(current)) return current;
    // 中身が変わらないなら書かない（空き待ちの間は毎秒同じ表示を書こうとするため。
    // 書くたびにアイコンの件数を数え直す処理が走る）
    const same = Object.entries(patch).every(([k, v]) => current[k as keyof EngineState] === v);
    if (same) return current;
    const next = { ...current, ...patch, updatedAt: Date.now() };
    await chrome.storage.local.set({ [ENGINE_KEY]: next });
    const changed = engineChanged;
    engineChanged = signal();
    changed.resolve();
    return next;
  };
  return engineSerial(run);
}

/**
 * ダウンロード済みの記録（中身のハッシュ → 名前・時刻）。重複の省略に使う。
 * 消さない限り増え続けるので、キューと同じく Service Worker の中に持っておき、1件ごとに全体を読み直さない。
 * 書き換えるのはこのファイルだけ（画面は件数を出すのに storage を読むだけ）
 */
type Hashes = HashRecords;
let hashCache: Hashes | null = null;

async function loadHashes(): Promise<Hashes> {
  if (hashCache) return hashCache;
  const stored = await chrome.storage.local.get(HASHES_KEY);
  hashCache ??= (stored[HASHES_KEY] as Hashes | undefined) ?? {};
  return hashCache;
}

/** ダウンロード済みの中身のハッシュ（キューに入れるときに、同じ中身を除くために使う） */
export async function downloadedHashes(): Promise<Set<string>> {
  return new Set(Object.keys(await loadHashes()));
}

/** その中身をダウンロード済みか */
export async function isDownloaded(hash: string): Promise<boolean> {
  return Boolean((await loadHashes())[hash]);
}

// ダウンロード済みの記録の書き換えも1本にまとめる（同時に書くと片方の記録が消えるため）
const withHashLock = createSerial();

/** ダウンロード済みの記録（重複の省略に使う）を全部消す */
export function clearHashes(): Promise<void> {
  return withHashLock(async () => {
    await chrome.storage.local.remove(HASHES_KEY);
    hashCache = {};
  });
}

/** ダウンロード済みの記録から、指定した中身だけを消す。消した数を返す */
export function removeHashes(hashes: string[]): Promise<number> {
  return withHashLock(async () => {
    const next = { ...(await loadHashes()) };
    let removed = 0;
    for (const hash of hashes) {
      if (next[hash]) {
        delete next[hash];
        removed++;
      }
    }
    if (removed === 0) return 0;
    await chrome.storage.local.set({ [HASHES_KEY]: next });
    hashCache = next;
    return removed;
  });
}

/** 書き出したファイルから読んだ記録を足す（同じ中身は新しいほうを残す）。新しく増えた数を返す */
export function importHashes(add: HashRecords): Promise<number> {
  return withHashLock(async () => {
    const next = { ...(await loadHashes()) };
    const added = mergeHashes(next, add);
    await chrome.storage.local.set({ [HASHES_KEY]: next });
    hashCache = next;
    return added;
  });
}

/** ダウンロード済みとして記録する（何件かまとめて1回で書く） */
export function rememberHashes(entries: { hash: string; name: string }[]): Promise<void> {
  if (entries.length === 0) return Promise.resolve();
  return withHashLock(async () => {
    // 写しに足して、保存できてから入れ替える
    const next = { ...(await loadHashes()) };
    const at = Date.now();
    for (const { hash, name } of entries) next[hash] = { name, at };
    await chrome.storage.local.set({ [HASHES_KEY]: next });
    hashCache = next;
  });
}
