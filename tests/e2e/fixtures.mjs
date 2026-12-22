// E2E テストの土台。Playwright の Chromium にビルド済みの拡張機能（dist/）を入れて起動する。
// - www.linkex.io は、127.0.0.1 に立てた偽の Linkex（tests/support/fake-linkex.ts と作り物のドライブのページ）につなぐ。
//   Playwright の route は、拡張機能の裏のページ（offscreen.html）に埋め込んだページの通信には効かないので、本物のサーバーにする
// - ほかの宛先は名前解決を止めるので、外へは出ない（127.0.0.1 の偽の JD2 だけ通す）
// - テストごとに新しいプロファイルで起動する（storage も localStorage も毎回空）
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { test as base, chromium, expect } from '@playwright/test';
import { createFakeJd2, parseJdUrl } from '../support/fake-jd2.ts';
import { createFakeLinkex } from '../support/fake-linkex.ts';
import { selfSigned } from './self-signed.mjs';

const EXT_DIR = path.resolve(process.env.EXT_DIR || 'dist');
const LINKEX_HOST = 'www.linkex.io';
const API_PATH = '/__fake_api';

/** Linkex のアカウント一覧（Web版が localStorage に持つ形。トークンは作り物） */
const userCache = (linkex) => ({
  currentUid: linkex.currentUid,
  users: Object.fromEntries(
    [...linkex.accounts.values()].map((a) => [
      a.uid,
      {
        profile: { nickname: a.name, email: '' },
        credentials: { token: `fake-${a.uid}`, refreshToken: `fake-${a.uid}`, refreshTokenUpdatedAt: Date.now() },
        sessionStatus: a.uid === linkex.currentUid ? 'online' : 'logged_out',
      },
    ]),
  ),
});

const drivePage = (linkex) => `<!doctype html><html><head><meta charset="utf-8"><title>Fake Linkex</title>
<script>
if (localStorage.getItem('linkex_user_cache_v1') === null)
  localStorage.setItem('linkex_user_cache_v1', ${JSON.stringify(JSON.stringify(userCache(linkex)))});
</script>
<script type="module" src="/drive/assets/js/index-fake.js"></script></head><body>drive</body></html>`;

/** ページの通信部品の作り物。今のアカウント（localStorage）を添えて、偽の Linkex に聞く */
const DRIVE_MODULE = `
async function request(method, path, payload) {
  const { currentUid } = JSON.parse(localStorage.getItem('linkex_user_cache_v1'));
  const res = await fetch('${API_PATH}', { method: 'POST', body: JSON.stringify({ uid: currentUid, method, path, payload }) });
  const reply = await res.json();
  if (reply.status === 200) return reply.body;
  throw Object.assign(new Error(reply.body.message), {
    response: { status: reply.status, headers: reply.headers, data: reply.body },
  });
}
export const client = {
  get: (path, params) => request('get', path, params),
  post: (path, data) => request('post', path, data),
  instance: { request },
};
`;

/** 127.0.0.1 の空いているポートで待ち受ける */
async function listen(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function startLinkex(linkex) {
  return listen(
    https.createServer(selfSigned(LINKEX_HOST), async (req, res) => {
      const send = (status, type, body) => {
        res.writeHead(status, { 'content-type': `${type}; charset=utf-8` });
        res.end(body);
      };
      const { pathname } = new URL(req.url, `https://${LINKEX_HOST}`);
      if (pathname === API_PATH) {
        const { uid, method, path: apiPath, payload } = JSON.parse(await readBody(req));
        linkex.currentUid = uid;
        return send(200, 'application/json', JSON.stringify(linkex.handle(method, apiPath, payload)));
      }
      if (pathname.endsWith('.js')) return send(200, 'text/javascript', DRIVE_MODULE);
      if (pathname.startsWith('/drive/')) return send(200, 'text/html', drivePage(linkex));
      return send(404, 'text/plain', '');
    }),
  );
}

/** 偽の JD2 を 127.0.0.1 の空いているポートで立てる。本物と同じく、Origin ヘッダーの付いた要求は断る */
async function startJd2() {
  const jd = createFakeJd2();
  let rejected = 0;
  const server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.origin) {
      rejected++;
      return send(403, { type: 'AUTH_FAILED' });
    }
    const { path: apiPath, params } = parseJdUrl(new URL(req.url, 'http://127.0.0.1'));
    const reply = jd.handle(apiPath, params);
    send(reply.status, reply.body);
  });
  const { port, close } = await listen(server);
  return { jd, url: `http://127.0.0.1:${port}`, rejected: () => rejected, close };
}

export const test = base.extend({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright は第1引数を分割代入の形で書くことを求める（使うものがなくても {}）
  linkex: async ({}, use) => use(createFakeLinkex()),
  // biome-ignore lint/correctness/noEmptyPattern: 同上
  jd2: async ({}, use) => {
    const jd2 = await startJd2();
    await use(jd2);
    await jd2.close();
  },
  context: async ({ linkex }, use) => {
    const server = await startLinkex(linkex);
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: !process.env.HEADED,
      args: [
        `--disable-extensions-except=${EXT_DIR}`,
        `--load-extension=${EXT_DIR}`,
        `--host-resolver-rules=MAP ${LINKEX_HOST} 127.0.0.1:${server.port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`,
        '--ignore-certificate-errors',
        '--disable-background-networking',
        '--disable-component-update',
        '--no-first-run',
      ],
    });
    await use(context);
    await context.close();
    await server.close();
  },
  sw: async ({ context }, use) => {
    await use(context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker')));
  },
  /** 専用ページ。JD2 の接続先を偽の JD2 に向けてから開く */
  dashboard: async ({ context, sw, jd2 }, use) => {
    await sw.evaluate((jdUrl) => chrome.storage.local.set({ settings: { jdUrl, apiIntervalMs: 0 } }), jd2.url);
    const page = await context.newPage();
    await page.goto(`chrome-extension://${new URL(sw.url()).host}/dashboard.html`);
    await use(page);
  },
});

export { expect };
