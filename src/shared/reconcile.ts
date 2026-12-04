/**
 * キー付きの一覧を描き直すときに、前の要素をどれだけ使い回せるかを決める（DOM には触らない）。
 * 同じキーで中身の印（sig）も同じなら使い回し、違えば作り直す。前にあって無くなったもの・作り直すものの
 * 古い要素は drop に入れる。作り直しを減らすと、描き直しが軽くなり、選んでいたボタン・入力も残る
 */
export function planKeyed(
  prev: readonly { key: string; sig: string }[],
  next: readonly { key: string; sig: string }[],
): { steps: { key: string; reuse: boolean }[]; drop: string[] } {
  const prevSig = new Map(prev.map((p) => [p.key, p.sig]));
  const used = new Set<string>();
  const steps = next.map(({ key, sig }) => {
    const reuse = !used.has(key) && prevSig.get(key) === sig;
    if (reuse) used.add(key);
    return { key, reuse };
  });
  const drop = prev.filter((p) => !used.has(p.key)).map((p) => p.key);
  return { steps, drop };
}
