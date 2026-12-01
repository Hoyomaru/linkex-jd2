/**
 * 読み終わった共有のファイルを、キューに足す件に変える（storage は触らない。書き込みは background/enqueue.ts）
 */
import { relDirFor, sanitizeName, savePathKey, withNumber } from './files.ts';
import type { QueueItem } from './queue';
import type { WalkedFile } from './walk';

export interface WalkedShare {
  token: string;
  shareName: string;
  files: WalkedFile[];
  /** 共有全体が1つのフォルダの下にあるなら true。共有名の段を飛ばし、そのフォルダから保存する */
  collapseRoot?: boolean;
}

/**
 * items（キュー）の末尾に、shares のファイルを足す（items を書き換える）。
 * 中身（ハッシュ）が同じファイルは、名前やフォルダが違っても入れない：
 * 先に出てきた1件だけを入れ、キューにある件（省略した件は除く）やダウンロード済み（downloaded）と同じ中身も入れない。
 * 保存先の名前がぶつかるときは、番号を付けて分ける
 */
/** 足した結果の件数（messages.ts の AddFilesResult と同じ形） */
export interface AddCounts {
  added: number;
  addedBytes: number;
  alreadyQueued: number;
  sameContent: number;
}

export function appendWalked(items: QueueItem[], shares: WalkedShare[], downloaded: Iterable<string>, now: number): AddCounts {
  const counts: AddCounts = { added: 0, addedBytes: 0, alreadyQueued: 0, sameContent: 0 };
  // 追加のたびにキュー全体を調べ直さないよう、先に引けるようにしておく
  const queued = new Set(items.map((i) => `${i.shareToken}:${i.sourceFileId}`));
  const paths = new Set(items.map((i) => savePathKey(i.relDir, i.outName)));
  const contents = new Set(downloaded);
  for (const i of items) if (i.hash && i.state !== 'skipped') contents.add(i.hash);
  for (const share of shares) {
    for (const f of share.files) {
      if (queued.has(`${share.token}:${f.id}`)) {
        counts.alreadyQueued++;
        continue;
      }
      if (f.hash && contents.has(f.hash)) {
        counts.sameContent++;
        continue;
      }
      if (f.hash) contents.add(f.hash);
      const relDir = relDirFor(share.shareName, share.token, f.folders, Boolean(share.collapseRoot));
      const base = sanitizeName(f.name);
      let outName = base;
      for (let n = 2; paths.has(savePathKey(relDir, outName)); n++) {
        outName = withNumber(base, n);
      }
      queued.add(`${share.token}:${f.id}`);
      paths.add(savePathKey(relDir, outName));
      items.push({
        id: `${share.token}:${f.id}`,
        shareToken: share.token,
        shareName: share.shareName,
        sourceFileId: f.id,
        name: f.name,
        size: f.size,
        relDir,
        outName,
        hash: f.hash,
        state: 'pending',
        attempts: 0,
        addedAt: now,
        updatedAt: now,
      });
      counts.added++;
      counts.addedBytes += f.size ?? 0;
    }
  }
  return counts;
}
