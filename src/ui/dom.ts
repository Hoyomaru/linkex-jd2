/**
 * 画面の共通部品（専用ページ・ポップアップ・共有ページのパネルで使う）。
 * 要素の作り方・進み具合のバー・キー付きの一覧の差分描画をここにまとめる
 */
import { planKeyed } from '../shared/reconcile';
import { setBar } from './summary';

/** 要素を1つ作る（クラスと文字を付けて） */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

/** 進み具合のバー（.meter と中の div）。値と読み上げ用の名前も付ける。後から変えるときは setBar(bar, …) */
export function meter(className: string, pct: number, label: string): { meter: HTMLDivElement; bar: HTMLDivElement } {
  const box = el('div', className);
  const bar = el('div');
  box.append(bar);
  setBar(bar, pct, label);
  return { meter: box, bar };
}

export interface KeyedEntry {
  /** 一覧の中で要素を見分けるキー */
  key: string;
  /** 中身の印。前と同じなら要素を使い回し、違えば render で作り直す */
  sig: string;
  render: () => HTMLElement;
}

/**
 * container の子要素を entries に合わせる（差分描画）。キー（data-key）と印（data-sig）が前と同じ子は
 * そのまま残し、変わったものだけ作り直す。並びが変わった要素だけ動かす。
 * キーの無い子要素は取り除く。並べた順の要素を返す
 */
export function reconcile(container: HTMLElement, entries: KeyedEntry[]): HTMLElement[] {
  const prevEls = new Map<string, HTMLElement>();
  const prev: { key: string; sig: string }[] = [];
  for (const child of Array.from(container.children) as HTMLElement[]) {
    const key = child.dataset.key;
    if (key === undefined || prevEls.has(key)) {
      child.remove();
      continue;
    }
    prevEls.set(key, child);
    prev.push({ key, sig: child.dataset.sig ?? '' });
  }
  const plan = planKeyed(prev, entries);
  for (const key of plan.drop) prevEls.get(key)?.remove();
  const nodes = plan.steps.map((step, i) => {
    if (step.reuse) return prevEls.get(step.key)!;
    const node = entries[i].render();
    node.dataset.key = step.key;
    node.dataset.sig = entries[i].sig;
    return node;
  });
  // 置き場所が違うものだけ動かす（動かすと、その中で選んでいたボタンの選択が外れるため）
  let cursor = container.firstElementChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextElementSibling;
    else container.insertBefore(node, cursor);
  }
  return nodes;
}
