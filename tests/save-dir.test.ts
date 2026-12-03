import { test } from 'node:test';
import assert from 'node:assert/strict';
import { joinSaveDir } from '../src/shared/files.ts';

test('基準フォルダがドライブ直下でフォルダを足さないときは、ドライブ直下のまま（C: だけだとドライブ相対になる）', () => {
  assert.equal(joinSaveDir('C:\\', ''), 'C:\\');
  assert.equal(joinSaveDir('D:/', ''), 'D:\\');
});

test('ドライブ直下にフォルダを足す', () => {
  assert.equal(joinSaveDir('C:\\', 'share\\sub'), 'C:\\share\\sub');
});

test('末尾の区切りと / をそろえてつなぐ', () => {
  assert.equal(joinSaveDir('D:\\DL\\', 'a/b'), 'D:\\DL\\a\\b');
  assert.equal(joinSaveDir('D:/DL', ''), 'D:\\DL');
});

test('基準フォルダが分からない（JD2 が既定の保存先を返さない）ときは、足すフォルダだけ', () => {
  assert.equal(joinSaveDir(null, 'a'), 'a');
  assert.equal(joinSaveDir(undefined, ''), '');
});
