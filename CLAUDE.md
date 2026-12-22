# CLAUDE.md — linkex-jd2

> **このリポジトリは更新しない。** 開発と配布は [jd2-extensions](https://github.com/Hoyomaru/jd2-extensions) に移った。直す時は、そちらの `apps/linkex-jd2` を直す。

Linkex の共有ファイルを JDownloader 2 で落とすまで見届ける Edge 拡張（TypeScript・Vite・Biome・MV3）。
使い方は README.md、ビルド・テスト・しくみ（各ファイルの役割）は README の「開発メモ」にある。触る前にそこを読む。

## 確かめるコマンド

変えたら push の前にこれを通す（CI と同じ並び。数秒で終わる）。

```
npm run check && npm run typecheck && npm test && npm run build
```

Service Worker・裏の埋め込みページ・JD2 とのやり取りを変えたら `npm run e2e` も通す（CI の `e2e` でも動く）。
偽の Linkex・JD2 は `tests/support/` にあり、結合テストと E2E で共用している。

`npm run check` は Biome の lint と書式を見るだけ（直さない）。書式を直すのは `npm run format`。

## 進め方

- main へ直接 push しない（ルールセットで止まる）。ブランチを切って PR を作る。
- 必須のチェック `check`・`latest-node`・`e2e` が通ると auto-merge でマージされる（`gh pr merge --auto --squash`）。
- squash でマージされ、PR のタイトルと本文がそのままコミットになる。タイトルは「何をするか（補足）」、本文は「## 内容」と「## 確かめたこと（手元）」。
- 文章（README・コメント・PR・画面のエラー文）は日本語で、むずかしい言葉を避けて書く。
- 版を上げるときは `package.json` と `public/manifest.json` をそろえる（CI が確かめる）。`v<版>` のタグを push すると Release に zip が付く。

## 気をつけること

- テストは Node が `.ts` をそのまま動かす。テストから読む `src/shared/` のモジュールは、値を読む import に拡張子を付ける（`./files.ts`）。
- コンテンツスクリプト（`content.js`・`drive-frame.js`・`drive-frame-id.js`）は import を使えないので、別の vite 設定で 1 ファイルにまとめている。
- 1 件の状態の移り方（失敗の数え方・再試行・外す）は `src/shared/item-transitions.ts` の純粋な関数に置き、テストで確かめる。段階の結果を書くときは `store.ts` の `updateIfSameStage`・`updateIfNotReset` を使う。
- メッセージの種類を足したら `src/shared/message-guard.ts` も直す。共有ページのパネルから Linkex の呼び出しや設定の書き換えを受けないこと。トークンやログイン情報の値をページから外へ出さないこと。
- `private/`（調査メモ・やり取り）と `docs/superpowers/`（作業中の設計メモ）はコミットしない（`.gitignore` 済み）。
- `share-page.ts`・`engine.ts` は大きいので、次に大きく触るときに分ける。
- ビルドし直したら、拡張機能の一覧で「再読み込み」し、開いている共有ページも読み込み直す。
