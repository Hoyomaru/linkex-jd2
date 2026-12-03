import { describeError } from '../shared/error-text';
import { singleTopFolder } from '../shared/files';
import { appendWalked, type WalkedShare } from '../shared/queue-add';
import { parseShareTokens } from '../shared/share-url';
import type { AddFilesResult, EnqueueResult } from '../shared/messages';
import { walkShareInTab } from './linkex-tab';
import { truncatedText } from '../shared/walk';
import { downloadedHashes, mutateQueue } from './store';

export type { WalkedShare };

/** 同時に読む共有リンクの数 */
const SHARE_CONCURRENCY = 3;

/** 貼り付けたURL（複数可）の共有を読み、全ファイルをキューに追加する */
export async function enqueueShares(text: string, pageTabId?: number): Promise<EnqueueResult> {
  const startedAt = Date.now();
  const { tokens, invalid } = parseShareTokens(text);
  const result: EnqueueResult = {
    added: 0,
    addedBytes: 0,
    alreadyQueued: 0,
    sameContent: 0,
    invalid,
    failed: [],
    incomplete: [],
    elapsedMs: 0,
  };

  // 貼った順番どおりにキューへ並ぶよう、読み終わった順ではなく元の順で追加する
  const walked: (WalkedShare | null)[] = new Array(tokens.length).fill(null);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < tokens.length) {
      const index = nextIndex++;
      const token = tokens[index];
      const res = await walkShareInTab(token, { pageTabId }).catch((e) => ({
        ok: false as const,
        error: String(e?.message ?? e),
      }));
      if (res.ok) {
        walked[index] = { token, shareName: res.shareName, files: res.files, collapseRoot: singleTopFolder(res.files) !== null };
        const warning = truncatedText(res.truncated);
        if (warning) result.incomplete.push({ token, text: `「${res.shareName}」は${warning}` });
      } else {
        result.failed.push({ token, error: describeError(res.error) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SHARE_CONCURRENCY, tokens.length) }, worker));

  const counts = await addWalkedToQueue(walked.filter((w): w is WalkedShare => w !== null));
  result.added = counts.added;
  result.addedBytes = counts.addedBytes;
  result.alreadyQueued = counts.alreadyQueued;
  result.sameContent = counts.sameContent;
  result.elapsedMs = Date.now() - startedAt;
  return result;
}

/**
 * 読み終わった共有のファイル（全部または選んだ分）をキューに追加する（決め方は shared/queue-add.ts）
 */
export async function addWalkedToQueue(shares: WalkedShare[]): Promise<AddFilesResult> {
  const downloaded = await downloadedHashes();
  return mutateQueue((items) => appendWalked(items, shares, downloaded, Date.now()));
}
