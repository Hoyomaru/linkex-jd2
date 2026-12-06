/**
 * 拡張機能の中で使っている短いエラーの印（tab_unresponsive など）を、原因と対処がわかる文にする。
 * 印は判定にも使うので、作るところでは印のまま返し、画面に出す直前やログに書く直前にこれを通す。
 * 知らないエラーはそのまま返す。
 */
const TEXTS: Record<string, string> = {
  folder_not_found: 'このフォルダが共有の中に見つかりませんでした。共有ページを読み込み直してから、もう一度試してください',
  folder_ambiguous: '同じ名前のフォルダが同じ場所に複数あるため、どれか決められません。共有全体から選んで追加してください',
  tab_unresponsive: 'Linkexのタブが応答しません。Linkexのタブを一度表示してから、もう一度試してください',
  no_result: 'Linkexのページから返事がありませんでした。もう一度試してください（続くときはLinkexのタブを読み込み直してください）',
  index_not_found:
    'Linkexのページの部品が見つかりません。Linkexのタブを読み込み直してください（続くときはLinkex側の仕様が変わった可能性があります）',
  client_not_found:
    'Linkexのページの通信部品が見つかりません。Linkexのタブを読み込み直してください（続くときはLinkex側の仕様が変わった可能性があります）',
  no_response: '拡張機能の裏側が応答しません。edge://extensions でこの拡張機能を再読み込みしてください',
  frame_unavailable:
    '裏の埋め込みページが今は使えず、開いているLinkexのドライブのタブもありません。Linkexにログインしているか確かめてください',
};

/** 拡張機能を読み込み直した後、古いページから送ったときの Edge のエラー */
const STALE_PAGE = /Receiving end does not exist|Extension context invalidated/i;

/**
 * Linkex のページ（裏の埋め込み・タブ）が、ネットが切れた・Linkex が応えないなどで Edge のエラー画面になっていて、
 * 中でスクリプトを動かせなかったときの Edge のエラー（Frame with ID 0 is showing error page）
 */
const ERROR_PAGE = /is showing error page/i;
const ERROR_PAGE_TEXT =
  'Linkexのページを開けませんでした（ネットにつながっていないか、Linkexが応えていません）。少し待ってから、もう一度試してください';

/**
 * Linkex のページそのものが使えない失敗か（埋め込みもタブも使えない・ページがエラー画面）。
 * 共有ごとの失敗ではないので、続けてほかの共有を読んでも同じように失敗する
 */
export function isLinkexUnreachable(error: string): boolean {
  return error === 'frame_unavailable' || ERROR_PAGE.test(error);
}

/** chrome.storage の保存領域があふれたときのエラー（QUOTA_BYTES quota exceeded など） */
const STORAGE_FULL = /QUOTA_BYTES|quota exceeded/i;

export const STORAGE_FULL_TEXT =
  '拡張機能の保存領域がいっぱいで、キューや記録を保存できません。専用ページで「完了・省略を一覧から外す」を押すか、「ダウンロード済みの記録」を整理してください';

/** 保存領域があふれたエラーか */
export function isStorageFull(error: string): boolean {
  return STORAGE_FULL.test(error);
}

export function describeError(error: string): string {
  if (isStorageFull(error)) return `${STORAGE_FULL_TEXT}（${error}）`;
  if (ERROR_PAGE.test(error)) return `${ERROR_PAGE_TEXT}（${error}）`;
  if (STALE_PAGE.test(error)) return '拡張機能が更新されたため、つながりが切れました。このページを読み込み直してください';
  // 印のあとに詳しい中身（JSON など）が付くことがあるので、先頭の印で見分ける
  const code = /^([a-z_]+)(?:\s|$)/.exec(error)?.[1];
  const text = code ? TEXTS[code] : undefined;
  if (!text) return error;
  const rest = error.slice(code!.length).trim();
  return rest ? `${text}（${rest}）` : text;
}

/** 投げられたもの（Error でなくてもよい）を、ログや画面に出す文字にする */
export function errorText(e: unknown): string {
  return String((e as Error)?.message ?? e);
}
