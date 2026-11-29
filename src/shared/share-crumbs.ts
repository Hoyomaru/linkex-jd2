/**
 * 共有ページのパンくずから、今開いているフォルダの名前の並びを決める。
 * 共有ページはフォルダを開いても URL が変わらず、一度開いたフォルダに戻るときは通信もしないので、
 * 画面のパンくずだけが「今どこか」を確かに示す。
 *
 * lists はパンくずの候補（見えている分と、幅を測るための見えない写し）。
 * 見えている分は深いと途中が「…」になる（写しと同じ長さのこともある）ので、「…」を含む並びは使わず、
 * 残りでいちばん長いものを使う。先頭は「すべてのファイル」（言語で変わる）なので除く。
 * 使える候補が無い・空の名前がある（読み違い）ときは null、いちばん上なら []
 */
export function crumbPath(lists: string[][]): string[] | null {
  const cut = (name: string) => /^(…|\.\.\.)$/.test(name.trim());
  let longest: string[] | null = null;
  for (const list of lists) {
    if (list.some(cut)) continue;
    if (!longest || list.length > longest.length) longest = list;
  }
  if (!longest || longest.length === 0) return null;
  const names = longest.slice(1).map((name) => name.trim());
  return names.some((name) => name === '') ? null : names;
}
