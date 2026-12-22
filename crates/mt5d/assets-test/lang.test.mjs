import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// lang.js translates the page when it loads. Here the page is empty.
Object.assign(globalThis, {
  localStorage: { getItem: () => 'en' },
  document: { title: '', documentElement: {}, createTreeWalker: () => ({ nextNode: () => false }), querySelectorAll: () => [] },
  NodeFilter: {},
});
const { EN } = await import('../assets/en.js');
const { tr } = await import('../assets/lang.js');

const read = (file) => readFileSync(new URL(`../assets/${file}`, import.meta.url), 'utf8');
const SCRIPTS = ['app.js', 'ea-setup.js', 'tester.js', 'experts.js', 'chart-indicators.js'];

// Texts of index.html that are the same in both languages.
const SAME = new Set([
  'MT5D_TOKEN', 'Broker', 'ID', 'EN', 'Indonesia', 'English', 'Strategy', 'Tester', 'Strategy Tester', 'Equity', 'Balance', 'Margin', 'Free margin',
  'Watchlist', 'Bid', 'Ask', 'Spread', 'Tick', 'Timeframe', 'Volume', 'Order', 'SL', 'TP', 'Swap', 'Profit', 'Expert Advisor', 'Deposit',
  'Leverage', 'TF', 'Chart', 'Trade', 'TradingView Lightweight Charts™ Copyright (с) 2025 TradingView, Inc.', 'https://www.tradingview.com/',
]);

/** Where the template that starts with the backtick at `from` ends, and its key. */
function template(source, from) {
  let key = '';
  let values = 0;
  for (let i = from + 1; ; i++) {
    if (source[i] === '`') return { key, end: i };
    if (source[i] !== '$' || source[i + 1] !== '{') {
      key += source[i];
      continue;
    }
    key += `{${values++}}`;
    for (let depth = 0; ; i++) {
      if (source[i] === '`') i = template(source, i).end;
      else if (source[i] === '{') depth++;
      else if (source[i] === '}' && --depth === 0) break;
    }
  }
}

test('every text of the scripts has an English one', () => {
  for (const file of SCRIPTS) {
    const source = read(file);
    const keys = [...source.matchAll(/\btr\('([^']*)'\)/g)].map(([, key]) => key);
    for (const { index } of source.matchAll(/\btr`/g)) keys.push(template(source, index + 2).key);
    assert.ok(keys.length > 10, file);
    for (const key of keys) assert.ok(key in EN, `${file}: ${key}`);
  }
});

test('every text of the page has an English one', () => {
  const html = read('index.html').replace(/<!--.*?-->/gs, '');
  const texts = [...html.matchAll(/>([^<]+)</g), ...html.matchAll(/ (?:aria-label|title|placeholder)="([^"]*)"/g)].map(([, text]) => text.trim());
  for (const text of texts) if (/[a-z]{2}/i.test(text)) assert.ok(text in EN || SAME.has(text), text);
});

test('an English text uses the same values as the Indonesian one', () => {
  const values = (text) => [...new Set(text.match(/\{\d\}/g))].sort().join();
  for (const [key, text] of Object.entries(EN)) if (typeof text === 'string') assert.equal(values(text), values(key), key);
});

test('tr fills in values, and counts', () => {
  assert.equal(tr('Masuk'), 'Log in');
  assert.equal(tr('RSI'), 'RSI');
  assert.equal(tr`Akun ${7} belum berhenti. ${'{0}'}`, 'Account 7 has not stopped. {0}');
  assert.equal(tr`${1} posisi`, '1 position');
  assert.equal(tr`${2} posisi`, '2 positions');
});
