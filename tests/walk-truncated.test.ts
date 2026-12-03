import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkexBridgeWalkShare } from '../src/background/linkex-bridge.ts';
import { truncatedText } from '../src/shared/walk.ts';

/** 共有の中身を返す偽の通信部品。content(parentId, page) が一覧のページを返す */
function fakeShare(content: (parentId: string | undefined, page: number) => { list: unknown[]; pagination?: unknown }) {
  const g = globalThis as any;
  g.window = g;
  delete g.__linkexJd2WalkProgress;
  delete g.__linkexJd2WalkCancel;
  delete g.__linkexJd2Rate;
  g.__linkexJd2WalkClient = {
    get: async (path: string, params: any) => {
      if (path === '/api/drive/v1/share/get') return { code: 0, data: { share: { name: '共有' } } };
      return { code: 0, data: content(params.parent_id, params.page) };
    },
  };
}

test('30段より深いフォルダは読まず、読み切れなかったと知らせる', async () => {
  // 1段ごとにフォルダ1つとファイル1つ。40段まである
  fakeShare((parent) => {
    const depth = parent ? Number(parent.slice(1)) : 0;
    const list: unknown[] = [{ id: `f${depth}`, name: `${depth}.mp4`, size: 1 }];
    if (depth < 40) list.push({ id: `d${depth + 1}`, name: `d${depth + 1}`, type: 'folder' });
    return { list, pagination: { hasNext: false } };
  });
  const res = await linkexBridgeWalkShare('t', 4);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.files.length, 31);
  assert.deepEqual(res.truncated, { deepFolders: 1, pagedFolders: 0 });
});

test('500ページを超えるフォルダは続きを読まず、読み切れなかったと知らせる', async () => {
  fakeShare((_parent, page) => ({
    list: [{ id: `f${page}`, name: `${page}.mp4`, size: 1 }],
    pagination: { totalPages: 600, hasNext: true },
  }));
  const res = await linkexBridgeWalkShare('t', 6);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.files.length, 500);
  assert.deepEqual(res.truncated, { deepFolders: 0, pagedFolders: 1 });
});

test('読み切れたときは、知らせる印を付けない', async () => {
  fakeShare(() => ({ list: [{ id: 'f1', name: 'a.mp4', size: 1 }], pagination: { hasNext: false } }));
  const res = await linkexBridgeWalkShare('t', 2);
  assert.equal(res.ok && 'truncated' in res, false);
});

test('読み切れなかったことを知らせる文', () => {
  assert.equal(truncatedText(undefined), null);
  assert.equal(truncatedText({ deepFolders: 0, pagedFolders: 0 }), null);
  assert.match(truncatedText({ deepFolders: 2, pagedFolders: 0 }) ?? '', /30段より深いフォルダ 2個の中/);
  assert.match(truncatedText({ deepFolders: 1, pagedFolders: 3 }) ?? '', /500ページを超えるフォルダ 3個の続き/);
});
