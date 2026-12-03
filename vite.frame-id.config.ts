import { defineConfig } from 'vite';

// 裏の埋め込みページの中で drive-frame.js より先に動き、親がこの拡張機能かの印を付けるコンテンツスクリプト。
// コンテンツスクリプトは import を使えないので、1ファイルにまとめた IIFE としてビルドする。
export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    target: 'es2022',
    lib: {
      entry: 'src/content/drive-frame-id.ts',
      formats: ['iife'],
      name: 'LinkexJd2DriveFrameId',
      fileName: () => 'drive-frame-id.js',
    },
  },
});
