import { isOwnExtensionParent, PARENT_ID_ATTR } from '../shared/frame-parent';

/**
 * Linkex のドライブの中で、drive-frame.ts（MAIN world）より先に動く（ISOLATED world）。
 * この拡張機能の裏のページに埋め込まれたときだけ、html 要素に自分の ID を書いておく
 * （drive-frame.ts は、親の出どころがこの ID の拡張機能のときだけ頼みを受ける）
 */
const parentOrigin = window.top !== window ? (location.ancestorOrigins?.[0] ?? '') : '';
if (isOwnExtensionParent(parentOrigin, chrome.runtime.id)) {
  document.documentElement.setAttribute(PARENT_ID_ATTR, chrome.runtime.id);
}
