/**
 * 覚えておく必要がなくなったキー（キューから外された件・見届けを終えた件など）を、Map から捨てる。
 * 件ごとの記録は、件が途中で外されると消す機会がなく、Service Worker が動き続ける間たまっていくため
 */
export function keepOnlyKeys<K>(map: Map<K, unknown>, keep: ReadonlySet<K>): number {
  let removed = 0;
  for (const key of [...map.keys()]) {
    if (!keep.has(key)) {
      map.delete(key);
      removed++;
    }
  }
  return removed;
}
