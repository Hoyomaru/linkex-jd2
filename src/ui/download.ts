/** 文字列をファイルとして保存させる（ブラウザのダウンロードとして） */
export function downloadText(fileName: string, text: string, type = 'text/plain'): void {
  // メモ帳などで文字化けしないよう、先頭に BOM を付ける
  const blob = new Blob(['﻿', text], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
