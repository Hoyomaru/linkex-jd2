import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGroupCommit } from '../src/shared/group-commit.ts';

/** 保存先の代わり。save を止めておける */
function fakeStore(initial: number[]) {
  let stored = structuredClone(initial);
  const saves: number[][] = [];
  let gate: Promise<void> | null = null;
  let open: () => void = () => undefined;
  let failNext: Error | null = null;
  return {
    saves,
    get stored() {
      return stored;
    },
    hold() {
      gate = new Promise<void>((r) => {
        open = r;
      });
    },
    release() {
      const g = open;
      gate = null;
      g();
    },
    failOnce(e: Error) {
      failNext = e;
    },
    async save(s: number[]) {
      if (gate) await gate;
      if (failNext) {
        const e = failNext;
        failNext = null;
        throw e;
      }
      saves.push(structuredClone(s));
      stored = structuredClone(s);
    },
  };
}

function make(store: ReturnType<typeof fakeStore>) {
  let cache = structuredClone(store.stored);
  const commit = createGroupCommit<number[]>({
    load: async () => cache,
    save: (s) => store.save(s),
    commit: (s) => {
      cache = s;
    },
  });
  return { commit, cache: () => cache };
}

test('1つだけなら、その場で書いて結果を返す', async () => {
  const store = fakeStore([1]);
  const { commit, cache } = make(store);
  assert.equal(await commit((s) => s.push(2)), 2);
  assert.deepEqual(store.saves, [[1, 2]]);
  assert.deepEqual(cache(), [1, 2]);
});

test('書いている間に頼まれた変更は、次の1回にまとめて書く（頼まれた順に当てる）', async () => {
  const store = fakeStore([]);
  const { commit, cache } = make(store);
  store.hold();
  const first = commit((s) => {
    s.push(1);
    return 'a';
  });
  // 1回目の書き込みを止めている間に、3つ頼む
  await new Promise((r) => setTimeout(r, 0));
  const rest = [2, 3, 4].map((n) =>
    commit((s) => {
      s.push(n);
      return s.length;
    }),
  );
  store.release();
  assert.equal(await first, 'a');
  assert.deepEqual(await Promise.all(rest), [2, 3, 4]);
  // 1回目と、まとめた2回目だけ
  assert.deepEqual(store.saves, [[1], [1, 2, 3, 4]]);
  assert.deepEqual(cache(), [1, 2, 3, 4]);
});

test('書けなかったら、そのまとまりはすべて失敗にし、持っている中身も元のまま', async () => {
  const store = fakeStore([1]);
  const { commit, cache } = make(store);
  store.failOnce(new Error('full'));
  await assert.rejects(
    commit((s) => s.push(2)),
    /full/,
  );
  assert.deepEqual(cache(), [1]);
  // 次は書ける
  await commit((s) => s.push(3));
  assert.deepEqual(cache(), [1, 3]);
});

test('途中で例外を投げた変更だけ失敗にし、その変更の書きかけは残さない', async () => {
  const store = fakeStore([]);
  const { commit, cache } = make(store);
  store.hold();
  const first = commit((s) => s.push(1));
  await new Promise((r) => setTimeout(r, 0));
  const ok1 = commit((s) => s.push(2));
  const bad = commit((s) => {
    s.push(99);
    throw new Error('bad');
  });
  const ok2 = commit((s) => s.push(3));
  store.release();
  await first;
  await assert.rejects(bad, /bad/);
  assert.equal(await ok1, 2);
  assert.equal(await ok2, 3);
  assert.deepEqual(cache(), [1, 2, 3]);
});

test('変更の関数には写しを渡す（書けるまで、持っている中身は変わらない）', async () => {
  const store = fakeStore([1]);
  const { commit, cache } = make(store);
  store.hold();
  const p = commit((s) => s.push(2));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(cache(), [1]);
  store.release();
  await p;
  assert.deepEqual(cache(), [1, 2]);
});
