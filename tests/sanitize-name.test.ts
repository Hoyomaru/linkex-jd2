import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeName } from '../src/shared/files.ts';

test('長い名前は、拡張子を残して本体を切る', () => {
  const out = sanitizeName(`${'あ'.repeat(200)}.mp4`);
  assert.equal(out.length, 150);
  assert.match(out, /\.mp4$/);
});

test('切った位置の末尾が「.」や空白なら、それも消す（Windows が黙って落として名前が変わるため）', () => {
  // 150文字目で切ると「. .」で終わる名前
  const out = sanitizeName(`${'a'.repeat(147)}. . . .${'b'.repeat(20)}`);
  assert.equal(/[. ]$/.test(out), false, out);
});

test('絵文字などの2つで1文字の文字を、途中で切らない', () => {
  const out = sanitizeName(`a${'😀'.repeat(100)}.jpg`);
  assert.match(out, /\.jpg$/);
  // 対になっていない上位サロゲートが残っていないか
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), false, '壊れた文字が残っている');
});

test('末尾の全角空白の前の「.」も消す', () => {
  assert.equal(sanitizeName('abc.　'), 'abc');
  assert.equal(sanitizeName('abc . '), 'abc');
});

test('拡張子がとても長いときは、拡張子とみなさず全体を切る', () => {
  const out = sanitizeName(`a.${'x'.repeat(200)}`);
  assert.equal(out.length, 150);
});

test('短い名前と予約名の扱いは今までどおり', () => {
  assert.equal(sanitizeName('a:b?.mp4'), 'a_b_.mp4');
  assert.equal(sanitizeName('con.txt'), '_con.txt');
  assert.equal(sanitizeName('  '), '_');
});
