import { el } from './dom';

let seq = 0;

/**
 * 開け閉めできるまとまり（見出しのボタン・見出しの横の操作・中身）。
 * details/summary は summary の中にボタンを置けない（読み上げで中のボタンが届かず、押すと開閉もしてしまう）ので、
 * 開閉は見出しのボタン（aria-expanded・aria-controls 付き）で行い、操作のボタンはその外に並べる。
 * onToggle は利用者が開け閉めしたときだけ呼ぶ（描き直しで setOpen したときは呼ばない）
 */
export interface Disclosure {
  root: HTMLElement;
  /** 見出しのボタン。中身（名前・件数など）はここに入れる */
  button: HTMLButtonElement;
  /** 見出しの横に並べる操作 */
  actions: HTMLElement;
  /** 開いたときに見える中身 */
  body: HTMLElement;
  isOpen(): boolean;
  setOpen(open: boolean): void;
}

export function createDisclosure(className: string, open: boolean, onToggle: (open: boolean) => void): Disclosure {
  const root = el('section', className);
  const head = el('div', `${className}-head`);
  const button = el('button', `${className}-toggle`);
  button.type = 'button';
  const actions = el('div', `${className}-actions`);
  const body = el('div', `${className}-body`);
  body.id = `disclosure-${++seq}`;
  button.setAttribute('aria-controls', body.id);
  head.append(button, actions);
  root.append(head, body);

  const setOpen = (value: boolean) => {
    button.setAttribute('aria-expanded', String(value));
    body.hidden = !value;
    root.classList.toggle('open', value);
  };
  setOpen(open);
  button.addEventListener('click', () => {
    const next = button.getAttribute('aria-expanded') !== 'true';
    setOpen(next);
    onToggle(next);
  });
  return { root, button, actions, body, isOpen: () => button.getAttribute('aria-expanded') === 'true', setOpen };
}
