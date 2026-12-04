/**
 * 「読んで書き換えて保存する」を、頼まれた順に1本ずつ当てつつ、保存はまとめて行う。
 * 保存している間に頼まれた変更は、次の1回の保存にまとめる（キュー全体の保存は重く、担当が同時に
 * いくつも書くと、そのたびに全体を書いていたため）。
 *
 * - 各変更には、それまでの変更を当てた写しを渡す。例外を投げた変更は、その変更だけ失敗にし、書きかけは捨てる
 * - 頼んだ呼び出しは、その変更が保存できてから結果を返す（保存できなければ、そのまとまりはすべて失敗にし、
 *   持っている中身も元のまま）
 */
export function createGroupCommit<S>(opts: {
  /** 今の中身（保存済みのもの） */
  load: () => Promise<S>;
  /** 保存する */
  save: (state: S) => Promise<void>;
  /** 保存できた中身を、今の中身として持つ */
  commit: (state: S) => void;
  clone?: (state: S) => S;
}): <T>(fn: (state: S) => T) => Promise<T> {
  const clone = opts.clone ?? ((s: S) => structuredClone(s));
  type Job = { fn: (state: S) => unknown; resolve: (value: unknown) => void; reject: (e: unknown) => void };
  let pending: Job[] = [];
  let running = false;

  async function drain(): Promise<void> {
    running = true;
    try {
      while (pending.length > 0) {
        const batch = pending;
        pending = [];
        let state: S;
        try {
          state = await opts.load();
        } catch (e) {
          for (const job of batch) job.reject(e);
          continue;
        }
        const applied: { job: Job; result: unknown }[] = [];
        for (const job of batch) {
          const next = clone(state);
          try {
            const result = job.fn(next);
            state = next;
            applied.push({ job, result });
          } catch (e) {
            job.reject(e);
          }
        }
        if (applied.length === 0) continue;
        try {
          await opts.save(state);
          opts.commit(state);
          for (const { job, result } of applied) job.resolve(result);
        } catch (e) {
          for (const { job } of applied) job.reject(e);
        }
      }
    } finally {
      running = false;
    }
  }

  return <T>(fn: (state: S) => T): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      pending.push({ fn, resolve: resolve as (value: unknown) => void, reject });
      if (!running) void drain();
    });
}
