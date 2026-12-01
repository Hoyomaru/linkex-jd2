import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  exportHashes,
  fileStamp,
  formatEventsText,
  formatStamp,
  mergeHashes,
  parseHashExport,
  searchHashes,
  type HashRecords,
} from '../src/shared/records-io.ts';

const sample: HashRecords = {
  h1: { name: 'a.mp4', at: 1 },
  h2: { name: 'Bravo.MKV', at: 3 },
  h3: { name: 'c.jpg', at: 2 },
};

test('書き出したものは、そのまま読み込める', () => {
  const r = parseHashExport(exportHashes(sample, 10));
  assert.deepEqual(r, { ok: true, hashes: sample, skipped: 0 });
});

test('JSONでないもの・ほかのファイルは、理由を添えて断る', () => {
  const notJson = parseHashExport('abc');
  assert.equal(notJson.ok, false);
  assert.match(notJson.ok ? '' : notJson.error, /JSONとして読めません/);
  const other = parseHashExport(JSON.stringify({ hashes: {} }));
  assert.equal(other.ok, false);
  assert.match(other.ok ? '' : other.error, /記録のファイルではありません/);
});

test('形が崩れた記録は読み飛ばし、その数を返す', () => {
  const text = JSON.stringify({
    kind: 'linkex-jd2/downloaded-hashes',
    version: 1,
    hashes: { ok: { name: 'a', at: 1 }, noName: { at: 1 }, badAt: { name: 'b', at: 'x' }, nul: null },
  });
  const r = parseHashExport(text);
  assert.deepEqual(r, { ok: true, hashes: { ok: { name: 'a', at: 1 } }, skipped: 3 });
});

test('読み込んだ記録を足すときは、新しく増えた数を返し、同じ中身は新しいほうを残す', () => {
  const into: HashRecords = { h1: { name: 'old', at: 5 }, h2: { name: 'keep', at: 9 } };
  const added = mergeHashes(into, { h1: { name: 'new', at: 6 }, h2: { name: 'older', at: 1 }, h4: { name: 'd', at: 1 } });
  assert.equal(added, 1);
  assert.deepEqual(into, { h1: { name: 'new', at: 6 }, h2: { name: 'keep', at: 9 }, h4: { name: 'd', at: 1 } });
});

test('記録は名前の一部（大文字と小文字を区別しない）かハッシュで探し、新しい順に返す', () => {
  assert.deepEqual(
    searchHashes(sample, '', 10).hits.map((h) => h.hash),
    ['h2', 'h3', 'h1'],
  );
  assert.deepEqual(
    searchHashes(sample, 'bravo', 10).hits.map((h) => h.hash),
    ['h2'],
  );
  assert.deepEqual(
    searchHashes(sample, 'h3', 10).hits.map((h) => h.hash),
    ['h3'],
  );
  const limited = searchHashes(sample, '', 2);
  assert.equal(limited.total, 3);
  assert.equal(limited.hits.length, 2);
});

test('処理ログは古い順に1行1件で書き出す', () => {
  const at = new Date(2026, 11, 1, 9, 5, 3).getTime();
  const text = formatEventsText([
    { at: at + 1000, level: 'error', message: '二つ目' },
    { at, level: 'info', message: '一つ目' },
  ]);
  assert.equal(text, '2026-12-01 09:05:03 [情報] 一つ目\r\n2026-12-01 09:05:04 [エラー] 二つ目');
  assert.equal(formatStamp(at), '2026-12-01 09:05:03');
  assert.equal(fileStamp(at), '20261201-090503');
});
