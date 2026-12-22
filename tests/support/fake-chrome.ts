/**
 * Service Worker（src/background/）を Node で動かすための、偽の chrome API。background が使う分だけを用意する。
 *
 * Service Worker の再起動を作るため、「生きている世代」を持つ。止めた世代のコードが呼んだ・待っていた API は
 * 二度と返らない（本物も、止められると続きは動かない）。storage の中身・裏のページ・アラームは止めても残る
 */
type Listener = (...args: any[]) => unknown;

function createEvent() {
  let listeners: Listener[] = [];
  return {
    addListener: (fn: Listener) => {
      listeners.push(fn);
    },
    emit: (...args: unknown[]) => listeners.map((fn) => fn(...args)),
    clear: () => {
      listeners = [];
    },
  };
}

export interface FakeChromeOptions {
  /** 裏の埋め込みページ（offscreen.html の中の Linkex）への頼みに答える */
  onFrameRequest: (body: any) => unknown;
}

const EXTENSION_ID = 'test-extension-id';

export function createFakeChrome({ onFrameRequest }: FakeChromeOptions) {
  /** 今の世代。止めている間は 0（どの呼び出しも返らない） */
  let alive = 1;
  let lastGeneration = 1;
  let offscreenOpen = false;
  const events: ReturnType<typeof createEvent>[] = [];
  const event = () => {
    const e = createEvent();
    events.push(e);
    return e;
  };

  /** 呼び出しを非同期にし、その間に Service Worker が止められたら返さない */
  async function call<T>(fn: () => T | Promise<T>): Promise<T> {
    const generation = alive;
    const never = () => new Promise<never>(() => undefined);
    if (generation === 0) return never();
    await new Promise<void>((r) => setImmediate(r));
    if (generation !== alive) return never();
    let result: T;
    try {
      result = await fn();
    } catch (e) {
      if (generation !== alive) return never();
      throw e;
    }
    return generation === alive ? result : never();
  }

  const onChanged = event();
  /** 書き込みの回数（storage の種類とキーごと） */
  const writes = new Map<string, number>();

  function storageArea(area: string) {
    const data: Record<string, unknown> = {};
    const keysOf = (keys: unknown): string[] =>
      keys === undefined || keys === null
        ? Object.keys(data)
        : typeof keys === 'string'
          ? [keys]
          : Array.isArray(keys)
            ? keys
            : Object.keys(keys as object);
    return {
      /** テストから直接見る・置くための中身 */
      data,
      get: (keys?: unknown) =>
        call(() =>
          Object.fromEntries(
            keysOf(keys)
              .filter((k) => k in data)
              .map((k) => [k, structuredClone(data[k])]),
          ),
        ),
      set: (items: Record<string, unknown>) =>
        call(() => {
          const changes: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(items)) {
            // 本物は JSON にして持つので、値が undefined の項目は消える
            const next = JSON.parse(JSON.stringify(value));
            changes[key] = { oldValue: data[key], newValue: structuredClone(next) };
            data[key] = next;
            writes.set(`${area}.${key}`, (writes.get(`${area}.${key}`) ?? 0) + 1);
          }
          onChanged.emit(changes, area);
        }),
      remove: (keys: string | string[]) =>
        call(() => {
          const changes: Record<string, unknown> = {};
          for (const key of keysOf(keys)) {
            if (!(key in data)) continue;
            changes[key] = { oldValue: data[key] };
            delete data[key];
          }
          onChanged.emit(changes, area);
        }),
    };
  }

  const alarms = new Set<string>();
  const notifications: { id: string; title: string; message: string }[] = [];
  const nothing = () => call(() => undefined);

  const chrome = {
    storage: { onChanged, local: storageArea('local'), session: storageArea('session') },
    runtime: {
      id: EXTENSION_ID,
      getURL: (path: string) => `chrome-extension://${EXTENSION_ID}/${path.replace(/^\//, '')}`,
      ContextType: { TAB: 'TAB', OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      onMessage: event(),
      onInstalled: event(),
      onStartup: event(),
      getContexts: ({ contextTypes }: { contextTypes: string[] }) =>
        call(() => (contextTypes.includes('OFFSCREEN_DOCUMENT') && offscreenOpen ? [{ tabId: -1 }] : [])),
      sendMessage: (message: any) =>
        call(() => {
          if (message?.target !== 'linkex-frame' || !offscreenOpen) throw new Error('Receiving end does not exist.');
          return message.kind === 'reload' ? { ok: true } : onFrameRequest(message.body);
        }),
    },
    offscreen: {
      Reason: { DOM_SCRAPING: 'DOM_SCRAPING' },
      createDocument: () =>
        call(() => {
          offscreenOpen = true;
        }),
      closeDocument: () =>
        call(() => {
          offscreenOpen = false;
        }),
    },
    alarms: {
      get: (name: string) => call(() => (alarms.has(name) ? { name } : undefined)),
      create: (name: string) => call(() => void alarms.add(name)),
      onAlarm: event(),
    },
    notifications: {
      create: (id: string, o: { title: string; message: string }) =>
        call(() => void notifications.push({ id, title: o.title, message: o.message })),
      clear: nothing,
      onClicked: event(),
    },
    tabs: {
      onUpdated: event(),
      onRemoved: event(),
      get: () =>
        call(() => {
          throw new Error('No tab with id');
        }),
      query: () => call(() => []),
      // 裏の埋め込みページだけで足りるはずなので、固定タブを開こうとしたら分かるようにする
      create: () =>
        call(() => {
          throw new Error('結合テストでは固定タブを開きません');
        }),
    },
    action: { setBadgeText: nothing, setBadgeBackgroundColor: nothing, setBadgeTextColor: nothing, setTitle: nothing },
    contextMenus: { removeAll: (cb: () => void) => cb(), create: () => undefined, onClicked: event() },
    declarativeNetRequest: {
      RuleActionType: { MODIFY_HEADERS: 'modifyHeaders' },
      HeaderOperation: { REMOVE: 'remove' },
      ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
      updateSessionRules: nothing,
    },
  };

  return {
    chrome,
    call,
    writes,
    notifications,
    /** Service Worker を止める。待っていた呼び出しは返らなくなる */
    kill(): void {
      alive = 0;
      for (const e of events) e.clear();
    },
    /** 新しい Service Worker の世代を始める */
    revive(): void {
      alive = ++lastGeneration;
    },
  };
}
