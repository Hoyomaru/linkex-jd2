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
