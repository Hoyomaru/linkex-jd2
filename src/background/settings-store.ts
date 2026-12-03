/**
 * 設定の読み書き（Service Worker の中で使う）。設定の形と初期値は shared/settings.ts にある
 */
import { createSerial } from '../shared/async';
import { normalizeSettings, SETTINGS_KEY, type Settings } from '../shared/settings';

/**
 * 読んだ設定を覚えておく（JD2・Linkex を呼ぶたびに storage を読み直さないため）。
 * storage が変わったら onChanged で入れ替える。入れ替え損ねても古いまま動き続けないよう、
 * 覚えておくのは CACHE_MS までにして、過ぎたら読み直す
 */
const CACHE_MS = 30_000;
let cache: { value: Settings; at: number } | null = null;
let watching = false;

function watchChanges(): void {
  if (watching) return;
  watching = true;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && SETTINGS_KEY in changes)
      cache = { value: normalizeSettings(changes[SETTINGS_KEY].newValue), at: Date.now() };
  });
}

export async function loadSettings(): Promise<Settings> {
  watchChanges();
  if (cache && Date.now() - cache.at < CACHE_MS) return { ...cache.value };
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const value = normalizeSettings(stored[SETTINGS_KEY]);
  cache = { value, at: Date.now() };
  return { ...value };
}

/** 保存は1本ずつ（同時に保存すると、読んでから書くまでの間に入った片方の変更が消えるため） */
const saveSerial = createSerial();

export function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  return saveSerial(async () => {
    // 範囲の外・型の違う値を保存しないよう、読むときと同じくそろえてから書く
    const next = normalizeSettings({ ...(await loadSettings()), ...patch });
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    cache = { value: next, at: Date.now() };
    return { ...next };
  });
}
