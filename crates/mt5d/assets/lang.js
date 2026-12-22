// The language of the page. The Indonesian texts stand in index.html and in the code; en.js has
// the English ones. app.js imports this module first, so the page is translated before anything
// shows. Another language takes a reload: see the language choice in app.js.

import { EN } from './en.js';

export const LANG_KEY = 'mt5d-lang'; // in localStorage: 'id' or 'en'; when unset the browser decides

const saved = localStorage.getItem(LANG_KEY);
export const LANG = ['id', 'en'].includes(saved) ? saved : /^id\b/i.test(navigator.language) ? 'id' : 'en';
export const LOCALE = LANG === 'id' ? 'id-ID' : 'en-GB'; // for dates: the day comes before the month

/** tr('Masuk') or tr`Akun ${login}`. The key of a template has {0}, {1} and so on for its values. */
export function tr(text, ...values) {
  const key = typeof text === 'string' ? text : text.reduce((all, part, i) => `${all}{${i - 1}}${part}`);
  const found = LANG === 'en' ? EN[key] ?? key : key;
  return typeof found === 'function' ? found(...values) : found.replace(/\{(\d)\}/g, (_, i) => values[i]);
}

function translatePage() {
  document.title = tr(document.title);
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const node = texts.currentNode;
    const key = node.data.trim();
    if (key) node.data = node.data.replace(key, () => tr(key));
  }
  for (const name of ['aria-label', 'title', 'placeholder']) {
    for (const node of document.querySelectorAll(`[${name}]`)) node.setAttribute(name, tr(node.getAttribute(name)));
  }
}

document.documentElement.lang = LANG;
if (LANG === 'en') translatePage();
