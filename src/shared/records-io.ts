/**
 * ダウンロード済みの記録と処理ログを、ファイルに書き出す・読み込むための形（storage は触らない）
 */
import type { EventEntry } from './queue';

/** ダウンロード済みの記録（中身のハッシュ → 名前・時刻） */
export type HashRecords = Record<string, { name: string; at: number }>;

const EXPORT_KIND = 'linkex-jd2/downloaded-hashes';

/** 書き出すファイルの中身（JSON） */
export function exportHashes(hashes: HashRecords, now: number): string {
  return JSON.stringify({ kind: EXPORT_KIND, version: 1, exportedAt: now, hashes }, null, 1);
}

/**
 * 書き出したファイル（JSON）を読む。形が違えば、理由を添えて断る。
 * 1件ごとの形が崩れているものは読み飛ばし、その数を返す
 */
export function parseHashExport(text: string): { ok: true; hashes: HashRecords; skipped: number } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: 'JSONとして読めません。「書き出す」で作ったファイルを選んでください' };
  }
  const obj = data as { kind?: unknown; hashes?: unknown } | null;
  if (!obj || typeof obj !== 'object' || obj.kind !== EXPORT_KIND || !obj.hashes || typeof obj.hashes !== 'object') {
    return { ok: false, error: 'ダウンロード済みの記録のファイルではありません。「書き出す」で作ったファイルを選んでください' };
  }
  const hashes: HashRecords = {};
  let skipped = 0;
  for (const [hash, rec] of Object.entries(obj.hashes as Record<string, unknown>)) {
    const r = rec as { name?: unknown; at?: unknown } | null;
    if (
      !hash ||
      !r ||
      typeof r !== 'object' ||
      typeof r.name !== 'string' ||
      typeof r.at !== 'number' ||
      !Number.isFinite(r.at)
    ) {
      skipped++;
      continue;
    }
    hashes[hash] = { name: r.name, at: r.at };
  }
  return { ok: true, hashes, skipped };
}

/** 読み込んだ記録を足す。同じ中身がすでにあれば、新しいほうの時刻を残す。足した数（新しく増えた数）を返す */
export function mergeHashes(into: HashRecords, add: HashRecords): number {
  let added = 0;
  for (const [hash, rec] of Object.entries(add)) {
    const cur = into[hash];
    if (!cur) added++;
    if (!cur || rec.at > cur.at) into[hash] = rec;
  }
  return added;
}

/** 名前（またはハッシュ）に query を含む記録を、新しい順に limit 件まで返す。total は当てはまる数 */
export function searchHashes(
  hashes: HashRecords,
  query: string,
  limit: number,
): { total: number; hits: { hash: string; name: string; at: number }[] } {
  const q = query.trim().toLowerCase();
  const all = Object.entries(hashes)
    .filter(([hash, r]) => !q || r.name.toLowerCase().includes(q) || hash.toLowerCase() === q)
    .map(([hash, r]) => ({ hash, name: r.name, at: r.at }))
    .sort((a, b) => b.at - a.at);
  return { total: all.length, hits: all.slice(0, limit) };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 時刻を「2026-12-01 09:05:03」の形にする（その PC の時刻で） */
export function formatStamp(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const LEVEL_TEXT: Record<EventEntry['level'], string> = { info: '情報', warn: '警告', error: 'エラー' };

/** 処理ログを、古い順の1行1件の文にする（保存は新しい順なので並べ直す） */
export function formatEventsText(events: EventEntry[]): string {
  return [...events]
    .reverse()
    .map((e) => `${formatStamp(e.at)} [${LEVEL_TEXT[e.level] ?? e.level}] ${e.message}`)
    .join('\r\n');
}

/** 書き出すファイルの名前に付ける日時（例: 20261201-090503） */
export function fileStamp(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
