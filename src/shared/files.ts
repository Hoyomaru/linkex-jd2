/** 一覧の要素は { file: {...} } の形と、ファイルそのものの形がある */
export function unwrapFile(item: any): any {
  return item && typeof item === 'object' && item.file && typeof item.file === 'object' ? item.file : item;
}

export function isFolder(file: any): boolean {
  const t = String(file?.type ?? file?.fileType ?? '').toLowerCase();
  return t === 'folder' || t === 'dir' || file?.isDir === true || file?.isFolder === true;
}

/** 中身のハッシュ（重複判定に使う）。例: f4c8e2..._36766 */
export function contentHash(file: any): string | null {
  const h = file?.hash?.vgroup ?? file?.vgroup ?? null;
  return h ? String(h) : null;
}

export function formatBytes(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(Number(n))) return '-';
  let v = Number(n);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (Math.abs(v) >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
/** 名前の長さの上限（UTF-16 の数で。フォルダを含めたパス全体が長くなりすぎないように） */
const MAX_NAME = 150;
/** 長い名前を切るときに残す拡張子（16文字まで。空白やドットを含むものは拡張子とみなさない） */
const EXTENSION = /\.[^.\s]{1,16}$/u;

/** 末尾の「.」と空白（全角空白なども）を消す。Windows は末尾のこれらを黙って落とし、名前が変わってしまう */
const trimTail = (s: string) => s.replace(/[.\s]+$/u, '');

/** 先頭から n 文字までにする。2つで1文字の文字（絵文字など）の途中では切らない */
function cutAt(s: string, n: number): string {
  const cut = s.slice(0, n);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** Windowsで使えない文字を置き換え、ファイル名・フォルダ名として安全にする */
export function sanitizeName(name: string, fallback = '_'): string {
  let s = trimTail(
    String(name ?? '')
      .replace(/[\\/:*?"<>|]/g, '_')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ファイル名に使えない制御文字を消すため
      .replace(/[\u0000-\u001f]/g, '')
      .trim(),
  );
  if (!s) s = fallback;
  if (RESERVED.test(s)) s = `_${s}`;
  if (s.length <= MAX_NAME) return s;
  // 長い名前は拡張子を残して本体を切る（切ると拡張子が消え、何のファイルか分からなくなるため）
  const ext = EXTENSION.exec(s)?.[0] ?? '';
  const stem = trimTail(cutAt(s.slice(0, s.length - ext.length), MAX_NAME - ext.length));
  return `${stem || fallback}${ext}`;
}

/** 同じフォルダ内で名前がぶつかったら「名前 (2).拡張子」のように番号を付ける */
/**
 * 保存先がぶつかるかを比べるための鍵。Windows は大文字と小文字を区別しないので、
 * A.mp4 と a.mp4 は同じファイルになる（全角と半角は別のファイルなのでそろえない）
 */
export function savePathKey(relDir: string, outName: string): string {
  return `${relDir}\\${outName}`.toLowerCase();
}

export function withNumber(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return `${name} (${n})`;
  return `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
}

/**
 * 同じ共有の中で、同じ中身（ハッシュ）が前に出てきたファイルの ID を返す。
 * 名前やフォルダが違っても中身が同じなら、最初の1件だけを残すために使う（ハッシュが分からないものは比べない）
 */
export function laterCopies(files: { id: string; hash: string | null }[]): Set<string> {
  const seen = new Set<string>();
  const later = new Set<string>();
  for (const file of files) {
    if (!file.hash) continue;
    if (seen.has(file.hash)) later.add(file.id);
    else seen.add(file.hash);
  }
  return later;
}

/**
 * 共有の中身が全部1つのフォルダの下にあれば、そのフォルダ名を返す（なければ null）。
 * 「選んで追加」で一部だけ追加しても保存先がそろうよう、共有全体のファイルで判定する
 */
export function singleTopFolder(files: { folders: string[] }[]): string | null {
  const top = files[0]?.folders[0];
  if (top === undefined) return null;
  return files.every((f) => f.folders.length > 0 && f.folders[0] === top) ? top : null;
}

/**
 * 基準フォルダからの保存先（共有名\共有内のフォルダ）。
 * collapse なら共有名の段を飛ばし、共有の中の1つのフォルダから始める（フォルダを二重に開かずに済むように）
 */
export function relDirFor(shareName: string, token: string, folders: string[], collapse: boolean): string {
  const parts = collapse && folders.length > 0 ? folders : [shareName || token, ...folders];
  return parts.map((d, i) => sanitizeName(d, i === 0 ? token : '_')).join('\\');
}

/**
 * 「選んで追加」の検索。名前とフォルダを対象に、空白で区切った語がすべて含まれていれば一致
 * （大文字小文字・全角半角を区別しない）。空の検索はすべて一致
 */
export function matchesQuery(file: { name: string; folders: string[] }, query: string): boolean {
  const norm = (s: string) => s.normalize('NFKC').toLowerCase();
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = norm([...file.folders, file.name].join('/'));
  return words.every((w) => text.includes(w));
}

/**
 * JD2 に渡す保存先（基準フォルダ＋基準フォルダからの相対フォルダ）。区切りは \ にそろえる。
 * 基準フォルダがドライブ直下（C:\）なら区切りを残す（C: だけだとドライブ相対になり、JD2 の作業フォルダに保存される）。
 * 基準フォルダが分からなければ（JD2 が既定の保存先を返さないなど）、相対フォルダだけ
 */
export function joinSaveDir(base: string | null | undefined, rel: string): string {
  const joined = [base ?? '', rel]
    .map((p) => p.replace(/\//g, '\\').replace(/\\+$/, ''))
    .filter(Boolean)
    .join('\\');
  return /^[A-Za-z]:$/.test(joined) ? `${joined}\\` : joined;
}
