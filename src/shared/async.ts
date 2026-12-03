/** 指定した時間だけ待つ */
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 頼まれた順に1本ずつ実行する関数を作る（前の処理が失敗しても、次の処理は動かす）。
 * storage の「読んでから書く」を同時に走らせると、片方の書き込みが消えるので、それを防ぐのに使う
 */
export function createSerial(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => undefined);
    return next;
  };
}

/**
 * 同じ鍵の呼び出しを ttlMs のあいだ1つにまとめ、結果を使い回す。
 * 失敗（例外、または isFailure が真の結果）は覚えない。覚えると、ログインし直すなど直した後も同じ失敗を返し続ける
 */
export function createResultCache<K, V>(ttlMs: number, isFailure: (value: V) => boolean, now: () => number = Date.now) {
  const entries = new Map<K, { at: number; promise: Promise<V> }>();
  const forget = (key: K, promise: Promise<V>) => {
    if (entries.get(key)?.promise === promise) entries.delete(key);
  };
  return {
    get(key: K, fresh: boolean, make: () => Promise<V>): Promise<V> {
      const t = now();
      for (const [k, entry] of entries) if (t - entry.at >= ttlMs) entries.delete(k);
      const cached = entries.get(key);
      if (cached && !fresh) return cached.promise;
      const promise = make();
      entries.set(key, { at: t, promise });
      promise.then(
        (value) => {
          if (isFailure(value)) forget(key, promise);
        },
        () => forget(key, promise),
      );
      return promise;
    },
  };
}

/**
 * 待たずに走らせる処理の失敗を拾って onError に渡す（拾わないと unhandled rejection になり、
 * Service Worker のコンソールに出るだけで原因を追えない）。onError 自身の失敗（同期・非同期とも）は外に漏らさない
 */
export function settle(p: Promise<unknown>, onError: (e: unknown) => unknown): void {
  p.catch(async (e) => {
    try {
      await onError(e);
    } catch {
      // 失敗を知らせる処理まで失敗したら、あきらめる（保存領域があふれたなど）
    }
  });
}
