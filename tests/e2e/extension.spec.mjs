// ビルドした拡張機能を本物の Chromium に入れ、偽の Linkex と偽の JD2 で、追加から完了までを通す。
// 実行: npm run e2e（読み込むフォルダは EXT_DIR で変えられる）
import { expect, test } from './fixtures.mjs';

const SHARE_URL = 'https://www.linkex.io/f/share1';
const files = [
  { id: 'a', name: 'a.mp4', size: 1_000, hash: 'hash-a_1000' },
  { id: 'b', name: 'b.mp4', size: 2_000, hash: 'hash-b_2000' },
];

/** 専用ページの欄に共有 URL を入れて「キューに追加」を押す（「追加したら開始する」はオンのまま） */
async function addShare(dashboard) {
  await dashboard.locator('#queue-input').fill(SHARE_URL);
  await dashboard.locator('#queue-add').click();
  await expect(dashboard.locator('#add-result')).toContainText('2件');
}

test('共有 URL を追加すると、裏の埋め込みページで読んで JD2 に渡し、完了まで見届ける', async ({
  context,
  linkex,
  jd2,
  dashboard,
}) => {
  linkex.addAccount('u1', 'アカウントA');
  linkex.addShare('share1', '共有のなまえ', files);
  await addShare(dashboard);

  await expect.poll(() => jd2.jd.handed.map((h) => h.name).sort()).toEqual(['a.mp4', 'b.mp4']);
  expect(jd2.jd.downloads[0].dir).toBe('C:\\Downloads\\共有のなまえ');
  // Origin を外す決まりが効いている（付いていると JD2 に断られる）
  expect(jd2.rejected()).toBe(0);
  await expect(dashboard.locator('#queue-groups')).toContainText('ダウンロード中');

  jd2.jd.finishAll();
  await expect(dashboard.locator('#engine-message')).toHaveText('すべて終わりました', { timeout: 15_000 });
  await expect(dashboard.locator('#queue-groups')).toContainText('完了 2 / 2');
  // 固定タブは開いていない
  expect(context.pages().filter((p) => p.url().includes('linkex.io'))).toEqual([]);
});

test('転送量が尽きているアカウントから、Web版が覚えている別のアカウントに切り替えて取る', async ({ linkex, jd2, dashboard }) => {
  linkex.addAccount('u1', 'アカウントA', { used: 100, total: 100 });
  linkex.addAccount('u2', 'アカウントB');
  linkex.addShare('share1', '共有のなまえ', files);
  await addShare(dashboard);

  await expect.poll(() => jd2.jd.handed.length, { timeout: 20_000 }).toBe(2);
  expect(jd2.jd.handed.every((h) => h.url.includes('/u2/'))).toBe(true);
  await expect(dashboard.locator('#engine-message')).toContainText('アカウントB');
});
