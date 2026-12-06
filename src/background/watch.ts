/**
 * 共有の見張り。登録した共有を設定の間隔ごとに読み直し、新しく足されたファイルだけを扱う。
 * 流れは shared/watch-runner.ts（テストあり）、決まりは shared/share-watch.ts。ここでは storage・Linkex・キューなどをつなぐだけ。
 * 1分ごとの見回り（index.ts の tick）から checkDueWatches を呼ぶ
 */
import { WATCHES_KEY } from '../shared/share-watch';
import { createWatchRunner } from '../shared/watch-runner';
import { addWalkedToQueue } from './enqueue';
import { start } from './engine';
import { walkShareInTab } from './linkex-tab';
import { notify } from './notify';
import { loadSettings } from './settings-store';
import { inBackground, logEvent, readEngine } from './store';

const runner = createWatchRunner({
  load: async () => (await chrome.storage.local.get(WATCHES_KEY))[WATCHES_KEY],
  save: (watches) => chrome.storage.local.set({ [WATCHES_KEY]: watches }),
  // 見回りからの読み直しは利用者が見ていないときに動くので、固定タブを新しく開かない
  walk: (token, { background }) => walkShareInTab(token, { fresh: true, noNewTab: background }),
  addToQueue: addWalkedToQueue,
  readEngine,
  start,
  notify,
  log: logEvent,
  intervalHours: async () => (await loadSettings()).watchIntervalHours,
  background: inBackground,
});

export const { addWatches, removeWatch, setWatchMode, addPending, dismissPending, checkWatchesNow, checkDueWatches } = runner;
