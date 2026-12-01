/**
 * 同じものを見張る呼び出しが同時にいくつあっても、確かめる処理を1本にまとめる見張り。
 * 見張っている呼び出しがある間だけ interval ごとに check を呼び、true になったら、
 * そのとき見張っている呼び出しを全部 makeError で失敗にする。
 * trigger は、知らせ（タブの状態が変わったなど）を受けたときに、次の周期を待たずに確かめるためのもの
 */
export interface SharedWatcher<K> {
  watch(key: K): { promise: Promise<never>; stop: () => void };
  trigger(key: K): void;
  /** 今見張っている呼び出しの数（テスト用） */
  size(key: K): number;
}

export function createSharedWatcher<K>(
  check: (key: K) => Promise<boolean>,
  intervalMs: number,
  makeError: () => Error,
): SharedWatcher<K> {
  const entries = new Map<K, { timer: ReturnType<typeof setInterval>; rejects: Set<(e: Error) => void>; checking: boolean }>();

  const runCheck = async (key: K) => {
    const entry = entries.get(key);
    // 前の確かめが終わる前に次を始めない（確かめが遅いときに積み重ならないように）
    if (!entry || entry.checking) return;
    entry.checking = true;
    let hit = false;
    try {
      hit = await check(key);
    } catch {
      hit = false;
    } finally {
      entry.checking = false;
    }
    if (!hit) return;
    // そのとき見張っている呼び出しを全部失敗にする（見張りは、それぞれの stop で外れる）
    for (const reject of [...entry.rejects]) reject(makeError());
  };

  const remove = (key: K, reject: (e: Error) => void) => {
    const entry = entries.get(key);
    if (!entry) return;
    entry.rejects.delete(reject);
    if (entry.rejects.size === 0) {
      clearInterval(entry.timer);
      entries.delete(key);
    }
  };

  return {
    watch(key) {
      let rejectFn!: (e: Error) => void;
      const promise = new Promise<never>((_, reject) => {
        rejectFn = reject;
      });
      promise.catch(() => undefined); // 止めた後に失敗しても、未処理のエラーにしない
      let entry = entries.get(key);
      if (!entry) {
        entry = { timer: setInterval(() => void runCheck(key), intervalMs), rejects: new Set(), checking: false };
        entries.set(key, entry);
      }
      entry.rejects.add(rejectFn);
      return { promise, stop: () => remove(key, rejectFn) };
    },
    trigger(key) {
      if (entries.has(key)) void runCheck(key);
    },
    size(key) {
      return entries.get(key)?.rejects.size ?? 0;
    },
  };
}
