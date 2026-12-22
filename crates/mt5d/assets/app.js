import { LANG, LANG_KEY, LOCALE, tr } from './lang.js'; // first: it translates the page
import { CandlestickSeries, LineStyle, TickMarkType, createChart } from './lightweight-charts.js';
import { createIndicators } from './chart-indicators.js';
import { createSetup, createViews } from './ea-setup.js';
import { createExperts } from './experts.js';
import { createTester } from './tester.js';

const TOKEN_KEY = 'mt5d-token';
const ONE_CLICK_KEY = 'mt5d-one-click'; // in localStorage once the user agreed
const TIMEFRAME_KEY = 'mt5d-timeframes'; // in localStorage: { pins, last }
const TIMEFRAME_GROUPS = {
  [tr('Menit')]: ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M10', 'M12', 'M15', 'M20', 'M30'],
  [tr('Jam')]: ['H1', 'H2', 'H3', 'H4', 'H6', 'H8', 'H12'],
  [tr('Harian ke atas')]: ['D1', 'W1', 'MN1'],
};
const TIMEFRAMES = Object.values(TIMEFRAME_GROUPS).flat(); // shortest first
const PANEL_KEY = 'mt5d-panel'; // in localStorage: 'closed' while the watchlist and the ticket are put away
const TAB_KEY = 'mt5d-tab'; // in localStorage: the screen shown on phones
const DEFAULT_PINS = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'];
const BARS = 500; // enough for the chart, and quick
const DEEP_BARS = 2000; // what indicators need to settle, loaded after the chart shows
const VOLUME_MS = 10000; // ticks only approximate the volume of a bar, so MT5's own count is read this often
const PROBE_MS = 5000;
const RELOAD_MS = 5000;
const MAX_BACKOFF_MS = 15000;
const MAX_RESULTS = 100;
const TRADE_TIMEOUT_MS = 20000; // mt5d answers within 10 seconds
const ARM_MS = 500; // a confirming button stays locked this long
const QUIET_MS = 500; // Buy and Sell ignore clicks this long after a send or a change under the pointer
const ROWS_QUIET_MS = 700; // Tutup ignores clicks this long after the rows moved
const NOTICE_MS = 10000; // how long a success covers a header, see coversHeader
const MARKET_QUIET_MS = 60000; // without a new tick for this long the candle timer hides
const NONE = '—';

const $ = (id) => document.getElementById(id);

// ---- Theme ----

const THEME_KEY = 'mt5d-theme'; // in localStorage: 'light', 'dark' or 'system'; light when unset
const systemDark = matchMedia('(prefers-color-scheme: dark)');

const themeChoice = () => (['dark', 'system'].includes(localStorage.getItem(THEME_KEY)) ? localStorage.getItem(THEME_KEY) : 'light');

/** Sets data-theme on <html>; the charts repaint on the event 'mt5d-theme'. */
function applyTheme() {
  const choice = themeChoice();
  document.documentElement.dataset.theme = choice === 'dark' || (choice === 'system' && systemDark.matches) ? 'dark' : 'light';
  for (const select of document.querySelectorAll('.theme select')) select.value = choice;
  document.dispatchEvent(new Event('mt5d-theme'));
}

for (const select of document.querySelectorAll('.theme select')) {
  select.onchange = () => {
    localStorage.setItem(THEME_KEY, select.value);
    applyTheme();
  };
}
systemDark.addEventListener('change', applyTheme);
applyTheme();

// ---- Language: a choice reloads the page, see lang.js ----

const STAY_KEY = 'mt5d-stay'; // in sessionStorage: the page of the hub to come back to after that reload

/** Waits for requests that change something: their outcome would be lost, and closing many positions would end halfway. */
function reloadPage() {
  if (writes > 0 || bulk || moving.size) return setTimeout(reloadPage, 100);
  if (hubMode && token !== null && hubAccount === null) sessionStorage.setItem(STAY_KEY, hubPage);
  location.reload();
}

for (const select of document.querySelectorAll('.lang select')) {
  select.value = LANG;
  select.onchange = () => {
    localStorage.setItem(LANG_KEY, select.value);
    reloadPage();
  };
}

function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

/** Skips the write when nothing changed, so text selection survives. */
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

// ---- State: everything the screen shows ----

let token = sessionStorage.getItem(TOKEN_KEY); // under `mt5d hub`: the session of the web user
let hubMode = null; // under `mt5d hub`; null until the server told
let hubAccount = null; // under `mt5d hub`: the id of the account the trading view shows
let link = 'connecting'; // WebSocket: connecting, down or up
let status = { bridge: false, hello: null, symbols: [], trading: false };
let ticks = new Map(); // symbol -> tick, plus `dir`: 1 up, -1 down, 0 unknown; `at`: when it last moved on, 0 if never
// null: not received yet. An empty list: there are none.
let account = null;
let positions = null;
let orders = null;
// Server clock minus performance.now(), which no one can set. Old ticks give less, so the highest counts.
let serverOffset = -Infinity;
let movedAt = -Infinity; // when a tick last followed an older one, on performance.now()
let infos = new Map(); // symbol -> entry of /api/symbols
let selected = null;
let { pins, last: tf } = readTimeframes(); // pins: the timeframes in the quick row

/** Anything unusable in the storage falls back to the defaults. */
function readTimeframes() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(TIMEFRAME_KEY));
  } catch {
    saved = null;
  }
  const known = Array.isArray(saved?.pins) ? saved.pins.filter((name) => TIMEFRAMES.includes(name)) : [];
  // An empty list is a choice; a list with nothing but unknown names is damage.
  const usable = known.length > 0 || saved?.pins?.length === 0;
  return { pins: new Set(usable ? known : DEFAULT_PINS), last: TIMEFRAMES.includes(saved?.last) ? saved.last : 'M15' };
}

const isLive = () => link === 'up' && status.bridge;
const canTrade = () => isLive() && status.trading;

function clearLive() {
  ticks = new Map();
  account = positions = orders = null;
  serverOffset = -Infinity;
  clearHistory();
}

// ---- Formatting: MT5 style, a point for decimals and a space for thousands ----

const pad = (n) => String(n).padStart(2, '0');

function price(symbol, value) {
  const digits = infos.get(symbol)?.digits;
  return digits === undefined ? String(value) : value.toFixed(digits);
}

const level = (symbol, value) => (value === 0 ? NONE : price(symbol, value));

function money(value) {
  const [whole, cents] = Math.abs(value).toFixed(2).split('.');
  const sign = value < 0 && Number(value.toFixed(2)) !== 0 ? '−' : '';
  return `${sign}${whole.replace(/\B(?=(\d{3})+$)/g, ' ')}.${cents}`;
}

const volume = (value) => value.toFixed(Math.max(2, (String(value).split('.')[1] ?? '').length));

function spread(tick) {
  const digits = infos.get(tick.s)?.digits;
  return digits === undefined ? NONE : String(Math.round((tick.ask - tick.bid) * 10 ** digits));
}

// Server times are shown as they are: the UTC getters only avoid the browser's time zone.
const day = (ms) => new Date(ms).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', timeZone: 'UTC' });

function clock(ms) {
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// ---- Server ----

class ApiError extends Error {
  constructor(status, body) {
    super(body.error);
    this.status = status; // undefined: no answer
    this.code = body.code;
    this.outcome = body.outcome;
    this.messages = body.messages; // of the compiler
  }
}

let writes = 0; // requests on their way that change something

/** `hub`: a call to the hub itself, not to the open account. */
async function api(path, { timeout = 15000, hub = false, ...options } = {}) {
  const write = (options.method ?? 'GET') !== 'GET' ? 1 : 0;
  const used = token;
  const url = hubAccount === null || hub ? path : path.replace('/api/', `/api/a/${hubAccount}/`);
  let response, body;
  writes += write;
  try {
    response = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${used}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeout),
    });
    body = await response.json();
  } catch (e) {
    throw new ApiError(undefined, { error: String(e) });
  } finally {
    writes -= write;
  }
  if (response.status === 401 && used === token) logout(hubMode ? tr('Sesi kamu berakhir. Masuk lagi dengan password web.') : tr('Token belum cocok. Salin ulang MT5D_TOKEN dari server.'));
  if (!response.ok) throw new ApiError(response.status, body);
  return body;
}

function explain(error) {
  switch (error.status) {
    case undefined: return tr('Server belum menjawab.');
    case 503: return tr('MT5 belum siap menerima permintaan.');
    case 504: return tr('MT5 belum menjawab.');
    default: return tr`MT5 menolak permintaan (${error.message}).`;
  }
}

// ---- Connection ----

let session = 0; // Callbacks of older sessions are ignored.
let socket = null;
let attempt = 0;
let retryTimer;

async function connect() {
  clearTimeout(retryTimer);
  const id = ++session;
  // A WebSocket cannot tell a wrong token from other refusals; REST can.
  try {
    await api('/api/status', { timeout: PROBE_MS });
  } catch (e) {
    if (id !== session) return;
    if (hubMode && (e.status === 409 || e.status === 404)) leaveAccount(accountGone());
    else dropped();
    return;
  }
  if (id !== session) return;
  const path = hubAccount === null ? '/api/ws' : `/api/a/${hubAccount}/ws`;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`);
  socket = ws;
  ws.onopen = () => ws.send(JSON.stringify(hubMode ? { session: token } : { token }));
  ws.onmessage = ({ data }) => { if (id === session) receive(JSON.parse(data)); };
  ws.onclose = () => { if (id === session) dropped(); };
}

function disconnect() {
  clearTimeout(retryTimer);
  session++;
  socket?.close();
  socket = null;
  clearLive();
}

function dropped() {
  disconnect();
  link = 'down';
  const delay = Math.min(1000 * 2 ** attempt++, MAX_BACKOFF_MS);
  retryTimer = setTimeout(connect, delay * (0.75 + Math.random() / 2));
  changed();
}

/** A dead network does not close a WebSocket, so prices could freeze unnoticed. */
async function probe() {
  if (!socket) return;
  const id = session;
  try {
    await api('/api/status', { timeout: PROBE_MS });
  } catch (e) {
    if (id === session && e.status === undefined) dropped();
  }
}

function wake() {
  if (!token || document.hidden || (hubMode && hubAccount === null)) return;
  if (link === 'down') connect();
  else probe();
}

setInterval(probe, PROBE_MS);
addEventListener('online', wake);
addEventListener('offline', probe); // Not proof: a server on this machine stays reachable.
document.addEventListener('visibilitychange', wake);

function receive(event) {
  switch (event.t) {
    case 'snapshot':
      clearLive();
      link = 'up';
      attempt = 0;
      setStatus(event.status);
      event.ticks.forEach(setTick);
      ({ account, positions, orders } = event);
      changed();
      break;
    case 'status':
      setStatus(event);
      changed();
      break;
    case 'tick':
      setTick(event);
      break;
    case 'account':
      account = event;
      break;
    case 'positions':
      noteClosings(positions, event.items);
      positions = event.items;
      checkTrade();
      noteRates();
      break;
    case 'orders':
      orders = event.items;
      checkTrade();
      break;
  }
  checkDrag();
  draw();
}

function setStatus({ bridge, hello, symbols, trading }) {
  status = { bridge, hello, symbols, trading };
  if (!bridge) clearLive();
  for (const symbol of ticks.keys()) if (!symbols.includes(symbol)) ticks.delete(symbol);
}

function setTick(tick) {
  const old = ticks.get(tick.s);
  const dir = old ? Math.sign(tick.bid - old.bid) || old.dir : 0;
  // The first tick after connecting can be days old. Only one that follows it shows a moving market.
  const moved = old !== undefined && tick.ms > old.ms;
  ticks.set(tick.s, { ...tick, dir, at: moved ? Date.now() : old?.at ?? 0 });
  const now = performance.now();
  // After a pause the server can have changed to or from summer time.
  if (moved && now - movedAt > MARKET_QUIET_MS) serverOffset = -Infinity;
  if (moved) movedAt = now;
  serverOffset = Math.max(serverOffset, tick.ms - now);
  if (tick.s === selected) chartTick(tick);
}

let wasLive = false;

/** Runs after every change of connection or subscription. */
function changed() {
  if (bulk && !canTrade()) bulk.stopped = true; // Also when it comes right back.
  const live = isLive();
  const became = live && !wasLive;
  wasLive = live;
  if (became) {
    loadInfos();
    loadHistory();
  }
  if (!live) stopChart();

  const keep = status.symbols.includes(selected);
  if (!keep) selected = status.symbols[0] ?? null;
  checkTrade();
  if (live && (became || !keep)) loadChart();
  if ($('picker').open) drawPicker();
  overChanged();
  draw();
}

let infosTimer;

async function loadInfos() {
  clearTimeout(infosTimer);
  const id = session;
  try {
    const list = await api('/api/symbols');
    infos = new Map(list.map((info) => [info.s, info]));
  } catch {
    if (id === session && isLive()) infosTimer = setTimeout(loadInfos, RELOAD_MS);
    return;
  }
  setPrecision();
  if ($('picker').open) drawPicker();
  overChanged();
  draw();
}

// ---- Subscriptions ----

let saving = false;

async function saveSymbols(symbols) {
  if (saving) return;
  saving = true;
  showSaveError('');
  draw();
  try {
    const saved = await api('/api/subscriptions', { method: 'PUT', body: JSON.stringify({ symbols }) });
    // Usually the status event was faster.
    setStatus({ ...status, symbols: saved.symbols });
  } catch (e) {
    showSaveError(tr`Watchlist belum tersimpan. ${explain(e)} Coba lagi sebentar lagi.`);
  }
  saving = false;
  if (token) changed();
}

function showSaveError(text) {
  $('watch-error').textContent = text;
  $('picker-error').textContent = text;
}

function drawPicker() {
  const query = $('search').value.trim().toLowerCase();
  const found = [...infos.values()].filter(
    ({ s, desc }) => s.toLowerCase().includes(query) || (desc ?? '').toLowerCase().includes(query),
  );
  let note = '';
  if (!isLive()) note = tr('Daftar simbol bisa dipakai lagi setelah MT5 tersambung.');
  else if (!infos.size) note = tr('Memuat daftar simbol dari MT5.');
  else if (!found.length) note = tr('Simbol ini belum ditemukan. Coba nama lain.');
  else if (found.length > MAX_RESULTS) note = tr`${found.length} simbol cocok, ${MAX_RESULTS} pertama tampil di sini. Ketik nama untuk mempersempit.`;
  setText($('picker-note'), note);
  $('picker-list').replaceChildren(...found.slice(0, MAX_RESULTS).map(({ s, desc }) => {
    const button = el('button');
    const added = status.symbols.includes(s);
    button.type = 'button';
    button.disabled = added || saving || !isLive();
    button.append(el('b', s), el('span', desc ?? ''), el('i', added ? tr('Sudah ada') : tr('Tambah')));
    button.onclick = async () => {
      await saveSymbols([...status.symbols, s]);
      $('search').focus();
    };
    const item = el('li');
    item.append(button);
    return item;
  }));
}

$('add').onclick = () => {
  $('search').value = '';
  showSaveError('');
  $('picker').showModal();
  drawPicker();
  $('search').focus();
};
$('picker-close').onclick = () => closeDialog('picker');
$('search').oninput = drawPicker;

// ---- Chart ----

const chart = createChart($('chart'), {
  autoSize: true,
  // The logo needs an inline stylesheet, which the CSP blocks. The footer has the notice and link.
  layout: { attributionLogo: false, fontSize: 11, background: { color: 'transparent' } },
  localization: { locale: LOCALE },
  timeScale: {
    timeVisible: true,
    secondsVisible: false,
    rightOffset: 4,
    // Same clock format as the tables; null keeps the default for dates.
    tickMarkFormatter: (time, type) => (type === TickMarkType.Time ? clock(time * 1000).slice(0, 5) : null),
  },
  crosshair: { mode: 0 },
});
const series = chart.addSeries(CandlestickSeries);
// Before the trade labels, which are painted above it.
let barBox = null; // where the order bar lies in the chart, while it shows
const indicators = createIndicators({
  chart, series, box: $('chart-box'),
  top: () => (barBox ? barBox.y + barBox.height : 0),
  closed: quiet,
  changed: () => {
    loadDeeper();
    draw();
  },
});

let lineColors;

/** Rising candles are hollow and falling ones are filled, so colour is not the only cue. */
function paintChart() {
  const css = getComputedStyle(document.documentElement);
  const [bg, line, muted, up, down, sl, tp, ask, bid] = ['bg', 'line', 'muted', 'up', 'down', 'sl', 'tp', 'ask', 'bid'].map((name) => css.getPropertyValue(`--${name}`).trim());
  chart.applyOptions({
    layout: { textColor: muted, panes: { separatorColor: line, separatorHoverColor: muted } },
    grid: { vertLines: { color: line }, horzLines: { color: line } },
    rightPriceScale: { borderColor: line },
    timeScale: { borderColor: line },
  });
  series.applyOptions({
    upColor: bg, borderUpColor: up, wickUpColor: up,
    downColor: down, borderDownColor: down, wickDownColor: down,
    priceLineColor: bid, // By default the fill of the last candle, which is invisible for hollow ones.
  });
  lineColors = { bg, muted, up, down, sl, tp, ask, bid };
  indicators.setTheme(document.documentElement.dataset.theme === 'light');
  draw(); // The trade levels take the new colours.
}

let chartJob = 0;
let chartTimer;
let shown = ''; // symbol and timeframe of the bars in the chart
let lastBar = null;
let candles = []; // the bars in the chart as rows, with their volume
let deep = ''; // like `shown`, once its bars are enough for indicators
let deepLoading = false;
let deepTimer;
let fresh = false; // The bars are complete up to the latest tick.
let early = []; // Ticks that arrive while the bars load.
let chartMessage = '';
let drawing = false; // A frame is already requested.

paintChart();
document.addEventListener('mt5d-theme', paintChart);

function stopChart() {
  clearTimeout(chartTimer);
  clearTimeout(deepTimer);
  deepLoading = false;
  chartJob++;
  fresh = false;
  chartMessage = '';
}

function setPrecision() {
  const digits = infos.get(selected)?.digits;
  if (digits === undefined) return;
  series.applyOptions({ priceFormat: { type: 'price', precision: digits, minMove: 10 ** -digits } });
  indicators.setDigits(digits);
}

async function loadChart() {
  stopChart();
  const job = chartJob;
  const key = `${selected} ${tf}`;
  early = [];
  if (key !== shown) {
    setCandles([]);
    shown = deep = '';
  }
  if (!selected || !isLive()) return draw();
  chartMessage = tr`Memuat ${key}`;
  draw();

  let rows;
  try {
    rows = await api(`/api/bars?${new URLSearchParams({ symbol: selected, tf, count: BARS })}`);
  } catch (e) {
    if (job !== chartJob) return;
    chartMessage = e.message.startsWith('EA error 3:') // history not ready
      ? tr`MT5 sedang mengunduh riwayat ${key}. Grafik muncul sendiri setelah selesai.`
      : tr`Grafik ${key} belum termuat. ${explain(e)} Mencoba lagi setiap 5 detik.`;
    chartTimer = setTimeout(loadChart, RELOAD_MS);
    return draw();
  }
  if (job !== chartJob) return;
  setPrecision();
  // Older bars stay when the new ones follow on them, so a reconnect does not move the view.
  const first = rows[0]?.[0];
  const joins = key === shown && lastBar?.time >= first;
  if (!joins) deep = '';
  setCandles(joins ? [...candles.filter(([time]) => time < first), ...rows] : rows);
  if (key !== shown) {
    chart.priceScale('right').applyOptions({ autoScale: true });
    chart.timeScale().resetTimeScale();
  }
  shown = key;
  fresh = true;
  chartMessage = rows.length ? '' : tr`MT5 belum punya riwayat harga untuk ${key}.`;
  early.forEach(chartTick);
  loadDeeper();
  draw();
}

function setCandles(rows) {
  candles = rows;
  const bars = rows.map(([time, open, high, low, close]) => ({ time, open, high, low, close }));
  series.setData(bars);
  lastBar = bars.at(-1) ?? null;
  indicators.setBars(candles);
}

/** Puts older bars in front of the chart when there are indicators. Failing only delays them. */
async function loadDeeper() {
  if (!fresh || deep === shown || deepLoading || !candles.length || !indicators.any()) return;
  const job = chartJob;
  deepLoading = true;
  clearTimeout(deepTimer);
  let rows = null;
  try {
    rows = await api(`/api/bars?${new URLSearchParams({ symbol: selected, tf, count: DEEP_BARS })}`);
  } catch { /* MT5 can still be loading the history. */ }
  if (job !== chartJob) return;
  deepLoading = false;
  if (!rows) {
    deepTimer = setTimeout(loadDeeper, RELOAD_MS);
    return;
  }
  deep = shown;
  const older = rows.filter(([time]) => time < candles[0][0]);
  if (older.length) setCandles([...older, ...candles]);
}

setInterval(async () => {
  if (!fresh || document.hidden || !indicators.usesVolume()) return;
  const job = chartJob;
  let rows;
  try {
    rows = await api(`/api/bars?${new URLSearchParams({ symbol: selected, tf, count: 3 })}`);
  } catch {
    return; // The next round tries again.
  }
  if (job !== chartJob) return;
  for (const [time, , , , , count] of rows) {
    const bar = candles.slice(-5).find((row) => row[0] === time);
    if (bar) bar[5] = count;
  }
  indicators.tick();
}, VOLUME_MS);

const barSeconds = (name) => Number(name.slice(1)) * { M: 60, H: 3600, D: 86400, W: 604800 }[name[0]];

/** When the bar that starts at `time` ends. */
function barEnd(time, name) {
  if (name !== 'MN1') return time + barSeconds(name);
  const date = new Date(time * 1000);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000;
}

/** When the bar that holds `sec` starts, in server time like the bars themselves. */
function barStart(sec, name) {
  if (name === 'MN1') {
    const date = new Date(sec * 1000);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
  }
  const step = barSeconds(name);
  const offset = name === 'W1' ? 3 * 86400 : 0; // Weeks start on Sunday; the epoch was a Thursday.
  return Math.floor((sec - offset) / step) * step + offset;
}

function chartTick({ ms, bid }) {
  if (!fresh) {
    early.push({ ms, bid });
    return;
  }
  const time = barStart(ms / 1000, tf);
  if (lastBar && time < lastBar.time) return;
  if (lastBar?.time === time) {
    lastBar.high = Math.max(lastBar.high, bid);
    lastBar.low = Math.min(lastBar.low, bid);
    lastBar.close = bid;
    const count = candles.at(-1)[5] + 1;
    candles[candles.length - 1] = [time, lastBar.open, lastBar.high, lastBar.low, bid, count];
  } else {
    lastBar = { time, open: bid, high: bid, low: bid, close: bid };
    candles.push([time, bid, bid, bid, bid, 1]);
    chartMessage = '';
  }
  series.update({ ...lastBar });
  indicators.tick();
}

// ---- Trade levels: entries, pending orders, SL and TP as lines in the chart ----

const LEVEL_STYLES = { entry: LineStyle.Solid, pending: LineStyle.LargeDashed, sl: LineStyle.Dotted, tp: LineStyle.SparseDotted };
const LABEL_HEIGHT = 18;
// With the chart's own margins the candles then keep a third of the height.
const MAX_STRETCH = 2.1;

let levels = []; // of the selected symbol: { id, kind, price, title, color, labelled, active, table, ticket }
let levelState = [];
const levelLines = new Map(); // level id -> its line and the options it has now

/** The levels to show, most important first. */
function wantedLevels() {
  if (!isLive()) return [];
  const mine = (positions ?? []).filter((p) => p.s === selected).reverse(); // newest first
  const waiting = (orders ?? []).filter((o) => o.s === selected).reverse();
  const items = [
    ...mine.map((p) => ({ table: 'positions', item: withMove(p), kind: 'entry', at: p.open, buy: p.side === 'buy', name: `${sideName(p.side)} ${volume(p.vol)}`, extra: ` ${signed(p.profit)}` })),
    ...waiting.map((o) => ({ table: 'orders', item: withMove(o), kind: 'pending', at: o.price, buy: o.type.startsWith('buy'), name: `${typeName(o.type)} ${volume(o.vol)}`, extra: '' })),
  ];
  // Two equal names get the end of their ticket, so each SL and TP has one owner.
  const names = items.map(({ name }) => name);
  for (const entry of items) {
    if (names.filter((name) => name === entry.name).length > 1) entry.name += ` #${String(entry.item.ticket).slice(-4)}`;
  }
  return [
    ...items.map(({ table, item, kind, at, buy, name, extra }) => ({ table, ticket: item.ticket, id: `${kind} ${item.ticket}`, kind, price: at, title: name + extra, color: lineColors[buy ? 'up' : 'down'] })),
    ...items.flatMap(({ table, item, kind, name }) => ['sl', 'tp'].filter((key) => item[key] !== 0).map((key) => (
      { table, ticket: item.ticket, id: `${kind} ${item.ticket} ${key}`, kind: key, price: item[key], color: lineColors[key], ...moveLabel(item.ticket, key, `${key.toUpperCase()} ${name}`) }))),
  ];
}

function drawLevels() {
  checkDrag();
  followPointer();
  const { height } = chart.paneSize();
  if (!drag) {
    const near = hover && levelNear(hover)?.id;
    if (near !== hot && hotUntil === Infinity) {
      hotUntil = performance.now() + HOT_MS;
      setTimeout(draw, HOT_MS + 20);
    }
    hot = hover && (levelAt(hover)?.id ?? null);
    if (near === hot) hotUntil = Infinity;
  }
  dragArea.classList.toggle('grab', drag !== null || hot !== null);
  const state = [positions, orders, selected, infos, isLive(), lineColors, height, drag, moving, hot, drag && ticks.get(selected)];
  if (state.every((value, i) => value === levelState[i])) return;
  levelState = state;

  const before = levels.map(({ price: at }) => at).join();
  const room = Math.max(3, Math.floor((height * 0.7) / LABEL_HEIGHT)); // more labels would pile up
  levels = wantedLevels().map((level, i) => ({ ...level, labelled: i < room || level.active === true }));
  const ids = new Set(levels.map(({ id }) => id));
  for (const [id, { line }] of levelLines) {
    if (ids.has(id)) continue;
    series.removePriceLine(line);
    levelLines.delete(id);
  }
  for (const { id, kind, price: at, color, labelled } of levels) {
    const options = { price: at, color, lineWidth: id === hot ? 3 : 1, lineStyle: LEVEL_STYLES[kind], axisLabelVisible: labelled };
    const text = JSON.stringify(options);
    const known = levelLines.get(id);
    if (!known) levelLines.set(id, { line: series.createPriceLine(options), text });
    else if (known.text !== text) {
      known.line.applyOptions(options);
      known.text = text;
    }
  }
  // Setting the provider again makes the chart fit the new levels now, not at the next tick.
  if (levels.map(({ price: at }) => at).join() !== before) series.applyOptions({ autoscaleInfoProvider: fitLevels });
  repaintLabels();
}

let askLine = null;
let askText = ''; // the options that askLine has now

/** The chart draws the bid line itself; this is its partner. It takes no part in the scale. */
function drawAsk() {
  const tick = isLive() && fresh ? ticks.get(selected) : undefined;
  const options = tick && { price: tick.ask, color: lineColors.ask, lineWidth: 1, lineStyle: LineStyle.Solid };
  const text = tick ? JSON.stringify(options) : '';
  if (text === askText) return;
  askText = text;
  if (!tick) {
    series.removePriceLine(askLine);
    askLine = null;
  } else if (askLine) askLine.applyOptions(options);
  else askLine = series.createPriceLine(options);
}

// ---- Time left of the candle, on the price axis under the Bid ----

// The chart stacks the tags on the axis from the Bid outwards, so one that lies just below the
// Bid comes directly under its tag, and the others make room.
const TAG_HEIGHT = 11 * (1 + 5 / 12); // of a tag with the chart's font size
let timerText = '';
let timerTimer;
let repaintTimer = () => {};

const bidY = () => (lastBar ? series.priceToCoordinate(lastBar.close) : null);

const timerTag = {
  text: () => padDigits(timerText),
  coordinate: () => (bidY() ?? 0) + 0.01,
  visible: () => timerText !== '' && bidY() >= 0 && bidY() <= chart.paneSize().height,
  tickVisible: () => false,
  textColor: () => lineColors.bid,
  backColor: () => lineColors.bg,
};
const timerTags = [timerTag];
series.attachPrimitive({ priceAxisViews: () => timerTags, attached: ({ requestUpdate }) => { repaintTimer = requestUpdate; } });

/** Fills up narrow digits with hair spaces: the font of the axis gives a 1 less room than a 0. */
const padDigits = (() => {
  const context = el('canvas').getContext('2d');
  context.font = `11px ${chart.options().layout.fontFamily}`;
  const width = (text) => context.measureText(text).width;
  const padded = [...'0123456789'].map((digit) => {
    const count = Math.max(0, Math.round((width('0') - width(digit)) / width('\u200a')));
    return digit.padStart(1 + Math.floor(count / 2), '\u200a').padEnd(1 + count, '\u200a');
  });
  return (text) => text.replace(/\d/g, (digit) => padded[digit]);
})();

function timeLeft(sec) {
  if (sec > 86400) return tr`${Math.floor(sec / 86400)} hari ${Math.floor((sec % 86400) / 3600)} jam`;
  const rest = `${pad(Math.floor(sec / 60) % 60)}:${pad(sec % 60)}`;
  return sec > 3600 ? `${Math.floor(sec / 3600)}:${rest}` : sec === 3600 ? '60:00' : rest;
}

/** Runs with every drawing and at every full second. Counts only while the market moves. */
function drawTimer() {
  clearTimeout(timerTimer);
  const tick = ticks.get(selected);
  const runs = isLive() && fresh && lastBar && tick && Math.abs(Date.now() - tick.at) < MARKET_QUIET_MS;
  // It waits at 00:00 for the tick that starts the next candle.
  const left = runs ? Math.max(0, barEnd(lastBar.time, tf) * 1000 - serverNow()) : 0;
  const text = runs ? timeLeft(Math.ceil(left / 1000)) : '';
  if (runs && !document.hidden) timerTimer = setTimeout(drawTimer, left % 1000 || 1000);
  if (text === timerText) return;
  timerText = text;
  repaintTimer();
}

document.addEventListener('visibilitychange', drawTimer);

/** The level whose tag on the axis lies at `y`. Where tags are crowded they are not beside their lines. */
function tagAt(y) {
  const bid = bidY();
  if (bid === null) return undefined;
  const tags = levels.filter(({ labelled }) => labelled).map((level) => ({ level, y: series.priceToCoordinate(level.price) }));
  if (askLine) tags.push({ y: series.priceToCoordinate(askLine.options().price) });
  if (timerTag.visible()) tags.push({ y: timerTag.coordinate() });
  for (const way of [1, -1]) {
    let at = bid;
    const side = tags.filter((tag) => (way > 0 ? tag.y > bid : tag.y <= bid)).sort((a, b) => way * (a.y - b.y));
    for (const tag of side) {
      at = way * Math.max(way * tag.y, way * at + TAG_HEIGHT);
      if (Math.abs(at - y) < TAG_HEIGHT / 2) return tag.level;
    }
  }
  return undefined;
}

let fitted = null; // what fitLevels returned last

/** Widens the automatic scale to the nearest levels, as long as the candles stay readable. */
function fitLevels(original) {
  if (drag) return fitted; // The scale must not move under the pointer.
  fitted = original();
  const info = fitted;
  if (!info?.priceRange) return info;
  const { minValue, maxValue } = info.priceRange;
  const limit = (maxValue - minValue) * MAX_STRETCH;
  let [low, high] = [minValue, maxValue];
  const distance = (at) => Math.max(minValue - at, at - maxValue);
  for (const at of levels.map((level) => level.price).sort((a, b) => distance(a) - distance(b))) {
    const [nextLow, nextHigh] = [Math.min(low, at), Math.max(high, at)];
    if (nextHigh - nextLow <= limit) [low, high] = [nextLow, nextHigh];
  }
  fitted = { ...info, priceRange: { minValue: low, maxValue: high } };
  return fitted;
}

/** Where each label goes: on its line at the left, or at the top or bottom edge for a level out of view. */
function placeLabels(measure, width, height) {
  const gap = width < 600 ? 12 : 24; // the line shows on both sides of its label
  const limit = Math.max(width * 0.75, Math.min(width, 300)); // keeps the newest candles free
  const boxes = [];
  const obstacles = [barBox, indicators.obstacle()].filter(Boolean);
  // Labels at nearly the same height go side by side.
  const place = (text, color, y, force, level) => {
    const box = { text, color, x: gap, y, width: measure(text) + 12, level };
    const hit = (other) => Math.abs(other.y - y) <= LABEL_HEIGHT && box.x < other.x + other.width + 4 && other.x < box.x + box.width + 4;
    for (const other of obstacles) if (y < other.y + other.height && other.y < y + LABEL_HEIGHT) box.x = Math.max(box.x, other.x + other.width + 4);
    for (let other = boxes.find(hit); other; other = boxes.find(hit)) box.x = other.x + other.width + 4;
    if (!force && box.x + box.width > limit) return false;
    boxes.push(box);
    return true;
  };

  const inside = [];
  const beyond = { top: [], bottom: [] };
  for (const level of levels) {
    const y = series.priceToCoordinate(level.price);
    if (y === null) continue;
    if (y < 0) beyond.top.push(level);
    else if (y > height) beyond.bottom.push(level);
    else inside.push({ ...level, y });
  }
  const row = (edge, i) => (edge === 'top' ? 6 + i * (LABEL_HEIGHT + 3) : height - 6 - LABEL_HEIGHT - i * (LABEL_HEIGHT + 3));
  for (const [edge, arrow] of [['top', '▲'], ['bottom', '▼']]) {
    const list = beyond[edge];
    const shownCount = list.length > 4 ? 3 : list.length;
    list.slice(0, shownCount).forEach((level, i) => place(tr`${arrow} ${level.title} di ${price(selected, level.price)}`, level.color, row(edge, i), true, level));
    if (list.length > shownCount) place(tr`${arrow} ${list.length - shownCount} level lagi`, lineColors.muted, row(edge, shownCount), true);
  }
  let bare = 0;
  let hidden; // the hovered level, when it has no label otherwise
  inside.sort((a, b) => (b.active === true) - (a.active === true)); // The dragged label stays at the left.
  for (const level of inside) {
    const { title, color, labelled, active, y } = level;
    const top = Math.min(Math.max(Math.round(y) - LABEL_HEIGHT / 2, 0), height - LABEL_HEIGHT);
    if (labelled && place(title, color, top, active, level)) continue;
    if (level.id === hot) hidden = [title, color, top, true, level];
    else bare += 1;
  }
  if (hidden) place(...hidden); // Last, so it pushes no other label aside.
  if (bare) place(tr`${bare} garis tampil tanpa label`, lineColors.muted, row('bottom', Math.min(beyond.bottom.length, 4)), true);
  return boxes;
}

function paintLabels(target) {
  target.useMediaCoordinateSpace(({ context, mediaSize: { width, height } }) => {
    context.font = '11px system-ui, sans-serif';
    context.textBaseline = 'middle';
    context.lineWidth = 1;
    // Every digit counts as a 0, so a new profit does not nudge the label beside it.
    const measure = (text) => Math.ceil(context.measureText(text.replace(/\d/g, '0')).width);
    labelBoxes = placeLabels(measure, width, height);
    for (const box of labelBoxes) {
      const filled = box.level?.active || (box.level && box.level.id === hot);
      context.fillStyle = filled ? box.color : lineColors.bg;
      context.fillRect(box.x, box.y, box.width, LABEL_HEIGHT);
      context.strokeStyle = context.fillStyle = box.color;
      context.strokeRect(box.x + 0.5, box.y + 0.5, box.width - 1, LABEL_HEIGHT - 1);
      if (filled) context.fillStyle = lineColors.bg;
      context.fillText(box.text, box.x + 6, box.y + LABEL_HEIGHT / 2 + 0.5);
    }
  });
}

// A primitive paints in the same frame as the lines, so the labels never lag. It sits above
// the candles and below the crosshair.
let labelBoxes = []; // as painted last
let repaintLabels = () => {};
const labelView = { zOrder: () => 'normal', renderer: () => ({ draw: paintLabels }) };
series.attachPrimitive({ paneViews: () => [labelView], attached: ({ requestUpdate }) => { repaintLabels = requestUpdate; } });

// ---- Dragging SL and TP in the chart: one request per release, sent at most once ----

const DRAG_NOTE_MS = 7000;
const HOT_MS = 600; // longer than it takes to press what is highlighted
const PAN_SLACK = 16;
const DRAG_WATCH = { positions: ['side', 'sl', 'tp'], orders: ['type', 'price', 'sl', 'tp'] };

const dragArea = $('chart');
let held = null; // The pointer that went down on a line. The chart gets none of its events.
// { table, item, key, entry, startX, startY, x, y, grip, slack, moved, price, tf, own }, replaced at every
// move. `key` is sl or tp, and null while a drag from the entry line is still on that line. `grip`
// is how far from the line it was grabbed. `own` are the changes of this page that MT5 can
// confirm during the drag.
let drag = null;
let hover = null; // the last move of a mouse over the chart without a button
let hot = null; // id of the level that a press would grab now
let hotUntil = 0; // A level that leaves a resting mouse can still be grabbed until then.
// ticket -> its changes [{ key, price, what }], the first one on its way to MT5 and the others
// waiting for it. Replaced, never changed.
let moving = new Map();
let rates = new Map(); // ticket -> { vol, open, seen }: the last values of profit per unit of price

/** How far the profit moves with the price, measured at every positions event. */
function noteRates() {
  rates = new Map((positions ?? []).map(({ ticket, s, side, vol, open, profit }) => {
    const tick = ticks.get(s);
    const at = side === 'buy' ? tick?.bid : tick?.ask;
    const old = rates.get(ticket);
    const seen = old?.vol === vol && old.open === open ? old.seen : [];
    // Below half a unit the rounding of the profit weighs too much.
    const rate = tick && at !== open && Math.abs(profit) >= 0.5 ? profit / (at - open) : NaN;
    return [ticket, { vol, open, seen: [...seen, rate].slice(-3) }];
  }));
}

/** The result at `at` in account currency when three measurements agree, else the distance in points. */
function resultText({ ticket, s, side, type, open, price: orderPrice }, at) {
  const buy = side === 'buy' || type?.startsWith('buy') === true;
  const distance = at - (open ?? orderPrice);
  const seen = rates.get(ticket)?.seen ?? [];
  const sizes = seen.map((rate) => (buy ? rate : -rate)); // above 0 when profit and price agree
  if (open !== undefined && sizes.length === 3 && sizes.every((size) => size > 0) && Math.max(...sizes) <= Math.min(...sizes) * 1.02) {
    return `≈ ${signed(seen.at(-1) * distance)} ${status.hello?.currency ?? ''}`.trim();
  }
  const points = Math.round((buy ? distance : -distance) * 10 ** infos.get(s).digits);
  return tr`${points > 0 ? '+' : points < 0 ? '−' : ''}${Math.abs(points)} poin`;
}

/** A position or order with the levels that are being dragged or sent. */
function withMove(item) {
  const moves = [...moving.get(item.ticket) ?? []];
  if (drag?.moved && drag.item.ticket === item.ticket) moves.push(drag);
  return moves.reduce((now, { key, price: at }) => (key ? { ...now, [key]: at } : now), item);
}

/** What a level's label says while it is dragged or sent. */
function moveLabel(ticket, key, title) {
  if (drag?.moved && drag.item.ticket === ticket && drag.key === key) {
    const wrong = dropError();
    const text = `${title} ${price(selected, drag.price)}`;
    return wrong
      ? { active: true, title: `✕ ${text} ${wrong.short}`, color: lineColors.muted }
      : { active: true, title: `${text} ${resultText(drag.item, drag.price)}` };
  }
  return { title: moving.get(ticket)?.some((move) => move.key === key) ? tr`${title} menunggu MT5` : title };
}

/** Why the level cannot be dropped where it is now, or null. */
function dropError() {
  const { item, key, price: at } = drag;
  const order = item.type !== undefined;
  const buy = order ? item.type.startsWith('buy') : item.side === 'buy';
  const tick = ticks.get(item.s);
  const text = levelErrors(item.s, buy, order ? item.price : buy ? tick.bid : tick.ask, order ? tr('harga order') : buy ? 'Bid' : 'Ask',
    key === 'sl' ? at : 0, key === 'tp' ? at : 0)[key];
  return text ? { short: tr('di sisi yang salah'), text } : null;
}

/** Why this level stays where it is. */
const stuckText = ({ table, ticket }) => (find(table, ticket)?.type?.endsWith('stop_limit')
  ? tr('Ubah order stop limit lewat aplikasi MT5.') : tr('Permintaan lain untuk tiket ini sedang berjalan. Coba lagi sebentar lagi.'));

function canDrag({ table, ticket }) {
  const item = find(table, ticket);
  return item !== undefined && (!busy.has(ticket) || moving.has(ticket))
    && !item.type?.endsWith('stop_limit'); // The EA refuses to change these.
}

/** Why no level can be dragged now, or ''. */
function dragProblem() {
  if (!status.trading) return tr('Trading sedang mati.');
  return fresh && infos.has(selected) && ticks.has(selected) ? '' : tr('Grafik sedang memuat data. Coba lagi sebentar lagi.');
}

/** The level under the pointer: by its label, else the nearest line or its price on the axis. */
function levelNear({ clientX, clientY, pointerType }) {
  const { left, top, width } = dragArea.getBoundingClientRect();
  const { height } = chart.paneSize();
  const [x, y] = [clientX - left, clientY - top];
  if (!isLive() || x < 0 || x >= width || y < 0 || y >= height) return null;
  const box = labelBoxes.find((b) => b.level && x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + LABEL_HEIGHT);
  const labelled = box && levels.find(({ id }) => id === box.level.id);
  if (labelled && canDrag(labelled)) return labelled;
  const tagged = x >= chart.paneSize().width ? tagAt(y) : undefined;
  if (tagged && canDrag(tagged)) return tagged;
  const reach = pointerType !== 'mouse' ? 13 : x < chart.paneSize().width ? 14 : 9;
  // Of two lines this close an SL or TP wins, since an entry can also be grabbed by its label.
  const rank = ({ level, distance }) => distance + (level.kind === 'entry' || level.kind === 'pending' ? 4 : 0);
  return levels
    .map((level) => ({ level, distance: Math.abs(series.priceToCoordinate(level.price) - y) }))
    .filter(({ distance }) => distance <= reach)
    .sort((a, b) => canDrag(b.level) - canDrag(a.level) || rank(a) - rank(b))[0]?.level ?? null;
}

/** The level that a press would grab. One that just left a resting mouse still counts. */
function levelAt(event) {
  if (!canTrade() || dragProblem()) return null;
  const level = levelNear(event);
  const still = hover && event.clientX === hover.clientX && event.clientY === hover.clientY;
  if (still && level?.id !== hot && performance.now() < hotUntil) {
    const last = levels.find(({ id }) => id === hot);
    if (last && canDrag(last)) return last;
  }
  return level && canDrag(level) ? level : null;
}

/** Says in the chart, beside the pointer, why a level cannot go there or was not sent. */
const dragNote = el('p');
dragNote.id = 'drag-note';
dragNote.hidden = true;
$('chart-box').append(dragNote);
let dragNoteTimer;

function showDragNote(text, { x, y } = {}, stay = false) {
  clearTimeout(dragNoteTimer);
  dragNote.hidden = !text;
  if (!text) return;
  setText(dragNote, text);
  const { left, top, width, height } = $('chart-box').getBoundingClientRect();
  const { offsetWidth, offsetHeight } = dragNote;
  const at = Math.min(Math.max(y - top, 0), height);
  dragNote.style.left = `${Math.max(8, Math.min(x - left + 14, width - offsetWidth - 8))}px`;
  dragNote.style.top = `${at + 14 + offsetHeight <= height ? at + 14 : at - 14 - offsetHeight}px`;
  if (!stay) dragNoteTimer = setTimeout(() => { dragNote.hidden = true; }, DRAG_NOTE_MS);
}

/** A drag that was not sent: the list of messages can be far from where the user looks. */
function notifyDrag(notice, spot) {
  notify(...notice);
  if (!drag?.moved) showDragNote(`${notice[1]} ${notice[2]}`, spot);
}

function endDrag() {
  if (!drag) return;
  drag = null;
  showDragNote('');
  dragArea.classList.remove('wrong');
  draw();
}

/** Ends a drag without sending. Once the line moved, it says why. */
function cancelDrag(reason) {
  if (!drag) return;
  const { moved, key, x, y } = drag;
  endDrag();
  if (moved && key) notifyDrag(['refused', tr('Belum terkirim.'), tr`Geseran ${key.toUpperCase()} batal. ${reason}`], { x, y });
}

/** Cancels a drag whose position, order or chart is no longer what it was at the start. */
function checkDrag() {
  if (!drag) return;
  const { table, item, own } = drag;
  const { ticket } = item;
  const mine = moving.get(ticket) ?? [];
  if (mine.some((move) => !own.includes(move))) drag = { ...drag, own: [...own, ...mine] };
  const now = find(table, ticket);
  // A change that this page sent itself is no reason to stop.
  const expected = now && { ...item };
  for (const { key, price: at } of drag.own) if (now?.[key] === at) expected[key] = at;
  const problem = tradeProblem({ kind: table, target: ticket, item: expected, watch: DRAG_WATCH[table] })
    || (selected !== item.s || tf !== drag.tf ? tr('Grafik berganti simbol atau timeframe.') : '')
    || (ticks.has(item.s) ? '' : tr('Harga simbol ini belum ada.'))
    || (busy.has(ticket) && !mine.length ? tr('Permintaan lain untuk tiket ini sedang berjalan.') : '');
  if (problem) return cancelDrag(problem);
  drag = { ...drag, item: now };
}

/** Puts the line at the pointer, also when the chart moved or its scale changed under it. */
function followPointer() {
  if (!drag?.moved) return;
  const { item, entry, x, y, grip } = drag;
  const { digits } = infos.get(item.s);
  const line = Math.min(Math.max(y - dragArea.getBoundingClientRect().top - grip, 0), chart.paneSize().height - 1);
  // Never 0, which would remove the level.
  const at = Math.max(Number(series.coordinateToPrice(line).toFixed(digits)), 10 ** -digits);
  let { key } = drag;
  if (entry) {
    const base = item.open ?? item.price;
    const buy = item.side === 'buy' || item.type?.startsWith('buy') === true;
    key = at === base ? null : (at < base) === buy ? 'sl' : 'tp';
  }
  if (at !== drag.price || key !== drag.key) drag = { ...drag, key, price: at };
  const wrong = key && dropError();
  dragArea.classList.toggle('wrong', Boolean(wrong));
  showDragNote(wrong ? wrong.text : '', { x, y }, true);
}

function dropLevel() {
  const { table, item, key, price: at, moved, x, y } = drag;
  const wrong = moved && key ? dropError() : null;
  endDrag();
  if (wrong) return notifyDrag(['refused', tr('Belum terkirim.'), wrong.text], { x, y });
  if (!moved || !key || at === withMove(item)[key]) return;

  const { ticket, s } = item;
  const waiting = moving.get(ticket) ?? [];
  const move = { key, price: at, spot: { x, y }, what: `${key.toUpperCase()} ${table === 'positions' ? tr`posisi ${ticket}` : tr`order ${ticket}`} ${s}` };
  moving = new Map(moving).set(ticket, [...waiting, move]);
  draw();
  if (!waiting.length) sendMoves(table, ticket);
}

/** Sends the changes of one ticket one after the other: each request also holds the other level. */
async function sendMoves(table, ticket) {
  setBusy(ticket, true);
  for (let moves = moving.get(ticket); moves?.length; moves = moving.get(ticket)) {
    const [move] = moves;
    const notice = await sendMove(table, ticket, move);
    const rest = moving.get(ticket).slice(1);
    const failed = notice[0] !== 'ok';
    if (failed && rest.length) notice[2] += tr` ${rest.map(({ what }) => tr`Perubahan ${what}`).join(', ')} belum terkirim karena menunggu yang ini.`;
    moving = new Map(moving);
    if (failed || !rest.length) moving.delete(ticket);
    else moving.set(ticket, rest);
    // What the other level is now is uncertain, so a change that builds on it stops too.
    if (notice[0] === 'unknown' && drag?.item.ticket === ticket) cancelDrag(tr('Hasil perubahan sebelumnya belum pasti.'));
    if (failed) notifyDrag(notice, move.spot);
    else notify(...notice);
  }
  setBusy(ticket, false);
  draw();
}

async function sendMove(table, ticket, { key, price: at, what }) {
  const item = find(table, ticket);
  const problem = tradeProblem({ kind: table, target: ticket, item, watch: [] });
  if (problem) return ['refused', tr('Belum terkirim.'), tr`Perubahan ${what}. ${problem}`];
  const { s, sl, tp } = item;
  const notice = await send({
    kind: table, method: 'PUT', path: `/api/${table}/${ticket}`, label: tr`Perubahan ${what}`,
    done: () => tr`${what} sekarang di ${price(s, at)}.`,
  }, { sl, tp, ...(table === 'orders' && { price: item.price }), [key]: at });
  if (notice[0] !== 'ok') return notice;
  // Until then the next change would send the old value back.
  if (item[key] !== at) await settled(table, ticket, key, item[key]);
  if (item[key] !== at && find(table, ticket)?.[key] === item[key] && moving.get(ticket).length > 1) {
    return ['unknown', tr('Hasil belum pasti.'), tr`${what} diterima broker, tapi nilai barunya belum terlihat. Periksa dulu sebelum menggeser lagi.`];
  }
  return notice;
}

/** A sideways drag from a line is meant for the chart: it must not change an SL or TP. */
function panInstead(pointerType) {
  const { startX: clientX, startY: clientY } = drag;
  const pointer = held;
  held = null;
  endDrag();
  dragArea.releasePointerCapture(pointer);
  if (pointerType !== 'mouse') return;
  document.elementFromPoint(clientX, clientY)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, buttons: 1, clientX, clientY }));
}

// These run before the chart's own handlers, which start a pan at mousedown or touchstart.
dragArea.addEventListener('pointerdown', (event) => {
  if (held !== null && event.pointerId !== held) return cancelDrag(tr('Jari kedua menyentuh grafik.'));
  held = null;
  endDrag();
  showDragNote('');
  if (event.button !== 0 || event.ctrlKey || !event.isPrimary) return;
  const level = levelAt(event);
  if (!level) {
    const near = levelNear(event);
    if (near) showDragNote(dragProblem() || stuckText(near), { x: event.clientX, y: event.clientY });
    return;
  }
  held = event.pointerId;
  dragArea.setPointerCapture(held);
  const { top } = dragArea.getBoundingClientRect();
  const { clientX: x, clientY: y } = event;
  const line = series.priceToCoordinate(level.price);
  const inside = line >= 0 && line < chart.paneSize().height; // Otherwise it was grabbed by its label at the edge.
  hot = level.id;
  drag = {
    table: level.table, item: find(level.table, level.ticket), key: level.kind === 'sl' || level.kind === 'tp' ? level.kind : null,
    entry: level.kind === 'entry' || level.kind === 'pending',
    startX: x, startY: y, x, y, grip: inside ? y - top - line : 0, slack: event.pointerType === 'mouse' ? 4 : 8,
    moved: false, price: level.price, tf, own: moving.get(level.ticket) ?? [],
  };
  draw();
}, true);

dragArea.addEventListener('pointermove', (event) => {
  const { pointerId, pointerType, clientX, clientY, buttons } = event;
  if (held === null) {
    hover = pointerType === 'mouse' && buttons === 0 ? { clientX, clientY, pointerType } : null;
    hotUntil = 0;
    if ((hover && (levelAt(hover)?.id ?? null)) !== hot) draw();
    else hotUntil = Infinity;
    return;
  }
  if (pointerId !== held) return;
  if (buttons === 0) {
    held = null;
    return cancelDrag(tr('Tombol mouse dilepas di luar jendela.'));
  }
  if (buttons !== 1) return cancelDrag(tr('Tombol mouse lain ditekan.'));
  checkDrag();
  if (!drag) return;
  const [across, along] = [Math.abs(clientX - drag.startX), Math.abs(clientY - drag.startY)];
  const sideways = across > 2 * along;
  // A hand often starts a little sideways, so the direction counts only after a while.
  if (!drag.moved && sideways && across >= PAN_SLACK) return panInstead(pointerType);
  // Outside the chart the line waits at the edge.
  drag = { ...drag, x: clientX, y: clientY, moved: drag.moved || (along >= drag.slack && !sideways) };
  followPointer();
  draw();
}, true);

dragArea.addEventListener('pointerup', (event) => {
  if (event.pointerId !== held) return;
  held = null;
  checkDrag();
  if (!drag) return;
  const y = event.clientY - dragArea.getBoundingClientRect().top;
  if (y < 0 || y >= chart.paneSize().height) return cancelDrag(tr('Garis dilepas di luar grafik.'));
  dropLevel();
}, true);

for (const type of ['pointercancel', 'lostpointercapture']) {
  dragArea.addEventListener(type, (event) => {
    if (event.pointerId !== held) return;
    held = null;
    cancelDrag(tr('Browser menghentikan geseran.'));
  }, true);
}
dragArea.addEventListener('pointerleave', () => {
  hover = null;
  if (hot !== null) draw();
});

// The chart can move or change its height during a drag.
new ResizeObserver(() => { if (drag) draw(); }).observe(dragArea);
addEventListener('scroll', () => { if (drag) draw(); });

for (const type of ['mousedown', 'touchstart', 'touchmove', 'wheel', 'contextmenu']) {
  dragArea.addEventListener(type, (event) => {
    if (held === null) return;
    if (type === 'contextmenu') cancelDrag(tr('Klik kanan ditekan.'));
    event.stopPropagation();
    if (event.cancelable) event.preventDefault(); // The page must not scroll either.
  }, { capture: true, passive: false });
}

addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !drag) return;
  event.preventDefault();
  cancelDrag(tr('Tombol Esc ditekan.'));
}, true);

// ---- Timeframes: a quick row, and a list with all of them ----

function saveTimeframes() {
  localStorage.setItem(TIMEFRAME_KEY, JSON.stringify({ pins: [...pins], last: tf }));
}

function chooseTimeframe(name) {
  if (tf === name) return;
  tf = name;
  saveTimeframes();
  loadChart();
}

function togglePin(name) {
  if (!pins.delete(name)) pins.add(name);
  saveTimeframes();
  draw();
}

function tfButton(text, className, action) {
  const button = el('button', text, className);
  button.type = 'button';
  button.onclick = action;
  return button;
}

const tfCells = new Map(); // timeframe -> its buttons
const tfGrid = []; // the list as rows of three, for the arrow keys

for (const [title, names] of Object.entries(TIMEFRAME_GROUPS)) {
  const grid = el('div', '', 'tf-grid');
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', title);
  for (const name of names) {
    const quick = tfButton(name, '', () => chooseTimeframe(name));
    const pick = tfButton(name, 'tf-pick', () => {
      $('tf-list').hidePopover();
      chooseTimeframe(name);
    });
    const pin = tfButton('', 'tf-pin', () => togglePin(name));
    pin.setAttribute('aria-label', tr`${name} di baris cepat`);
    const cell = el('div', '', 'tf-cell');
    cell.append(pick, pin);
    grid.append(cell);
    $('timeframes').append(quick);
    tfCells.set(name, { quick, pick, pin });
  }
  $('tf-groups').append(el('h3', title), grid);
  for (let i = 0; i < names.length; i += 3) tfGrid.push(names.slice(i, i + 3));
}

let tfInView = '';

function drawTimeframes() {
  for (const [name, { quick, pick, pin }] of tfCells) {
    const active = name === tf;
    const pinned = pins.has(name);
    quick.hidden = !pinned && !active;
    quick.setAttribute('aria-pressed', active);
    pick.setAttribute('aria-pressed', active);
    pin.setAttribute('aria-pressed', pinned);
    setText(pin, pinned ? '★' : '☆');
    pin.title = pinned ? tr('Keluarkan dari baris cepat') : tr('Taruh di baris cepat');
  }
  // On a phone the row scrolls: show the active one, without moving the page.
  const state = [tf, ...pins].join();
  if (tfInView === state) return;
  tfInView = state;
  const row = $('timeframes');
  const { offsetLeft: left, offsetWidth: width } = tfCells.get(tf).quick;
  if (left < row.scrollLeft) row.scrollLeft = left;
  else if (left + width > row.scrollLeft + row.clientWidth) row.scrollLeft = left + width - row.clientWidth;
}

$('tf-list').addEventListener('beforetoggle', ({ newState }) => {
  // The click that closes the list goes on to what lies under the pointer.
  if (newState === 'closed') quiet();
});

$('tf-list').addEventListener('toggle', ({ newState }) => {
  if (newState !== 'open') return;
  const list = $('tf-list');
  const button = $('tf-more').getBoundingClientRect();
  const { clientWidth: width, clientHeight: height } = document.documentElement;
  list.style.maxHeight = `${height - 24}px`;
  list.style.left = `${Math.max(12, Math.min(button.right, width - 12) - list.offsetWidth)}px`;
  list.style.top = `${Math.max(12, Math.min(button.bottom + 4, height - 12 - list.offsetHeight))}px`;
  tfCells.get(tf).pick.focus();
});

$('tf-list').onkeydown = (event) => {
  const [down, right] = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1] }[event.key] ?? [0, 0];
  if (!down && !right) return;
  event.preventDefault();
  const kind = event.target.classList.contains('tf-pin') ? 'pin' : 'pick';
  const name = TIMEFRAMES.find((key) => tfCells.get(key)[kind] === event.target);
  if (!name) return;
  const y = tfGrid.findIndex((row) => row.includes(name));
  const next = down
    ? tfGrid[y + down]?.[Math.min(tfGrid[y].indexOf(name), tfGrid[y + down].length - 1)]
    : TIMEFRAMES[TIMEFRAMES.indexOf(name) + right];
  if (next) tfCells.get(next)[kind].focus();
};

// The list is fixed in place, so it would come loose from its button.
for (const type of ['scroll', 'resize']) addEventListener(type, () => $('tf-list').hidePopover());

// ---- Drawing: at most once per frame ----

function draw() {
  if (drawing) return;
  drawing = true;
  requestAnimationFrame(() => {
    drawing = false;
    const trading = token !== null && (!hubMode || hubAccount !== null);
    $('login').hidden = token !== null || hubMode === null;
    $('app').hidden = !trading;
    $('hub').hidden = !hubMode || token === null || trading;
    drawLevels();
    drawAsk();
    drawTimer();
    if (!trading) return;
    drawConnection();
    drawAccount();
    drawWatchlist();
    drawChartPane();
    drawTicket();
    drawTrade();
    drawTable('positions', positions, tr('Belum ada posisi terbuka.'), positionCells);
    drawTabCount();
    drawTable('orders', orders, tr('Belum ada pending order.'), orderCells);
    drawRowGuard();
    drawHistory();
    drawBulk();
  });
}

function drawConnection() {
  const [state, text, detail] =
    isLive() ? ['live', 'Live', ''] :
    link === 'up' ? ['down', tr('MT5 terputus.'), tr('Menunggu MT5 tersambung lagi.')] :
    link === 'down' ? ['down', tr('Server terputus.'), tr('Mencoba menyambung lagi.')] :
    ['connecting', tr('Menyambung ke server'), ''];
  document.querySelector('header').dataset.state = state;
  setText($('conn-text'), text);
  setText($('conn-detail'), detail);
  const hello = isLive() ? status.hello : null;
  $('badge').hidden = !hello;
  if (hello) {
    setText($('badge'), hello.demo ? tr('Akun demo') : tr('Akun real'));
    $('badge').toggleAttribute('data-real', !hello.demo);
  }
}

function drawAccount() {
  for (const key of ['equity', 'balance', 'margin', 'free']) {
    const node = $(key);
    node.classList.toggle('wait', !account);
    setText(node, account ? `${money(account[key])} ${status.hello.currency}` : isLive() ? tr('menunggu') : NONE);
  }
}

const rows = new Map(); // symbol -> cells of its watchlist row

function chooseSymbol(symbol) {
  if (selected === symbol) return;
  selected = symbol;
  checkTrade();
  loadChart();
}

function watchRow(symbol) {
  const row = el('tr');
  const pick = el('button', symbol);
  pick.type = 'button';
  pick.title = symbol;
  pick.onclick = () => {
    chooseSymbol(symbol);
    if (oneColumn.matches) showTab('chart');
  };
  const remove = el('button', '×');
  remove.type = 'button';
  remove.setAttribute('aria-label', tr`Hapus ${symbol} dari watchlist`);
  remove.onclick = () => saveSymbols(status.symbols.filter((s) => s !== symbol));
  const dir = el('span', '', 'dir');
  const bidText = el('span');
  const [name, bid, ask, gap, time, last] = [el('td'), el('td', '', 'n'), el('td', '', 'n'), el('td', '', 'n'), el('td', '', 'n'), el('td')];
  name.append(pick);
  bid.append(dir, ' ', bidText);
  last.append(remove);
  row.append(name, bid, ask, gap, time, last);
  return { row, bid, dir, bidText, ask, gap, time, remove };
}

function drawWatchlist() {
  const { symbols } = status;
  if (symbols.length !== rows.size || symbols.some((s) => !rows.has(s))) {
    for (const symbol of rows.keys()) if (!symbols.includes(symbol)) rows.delete(symbol);
    for (const symbol of symbols) if (!rows.has(symbol)) rows.set(symbol, watchRow(symbol));
    $('watch-rows').replaceChildren(...symbols.map((s) => rows.get(s).row));
  }
  const today = day(Math.max(...[...ticks.values()].map((t) => t.ms), 0));
  for (const [symbol, cells] of rows) {
    const tick = ticks.get(symbol);
    cells.row.toggleAttribute('aria-current', symbol === selected);
    cells.bid.className = `n ${tick?.dir > 0 ? 'up' : tick?.dir < 0 ? 'down' : ''}`;
    setText(cells.dir, tick?.dir > 0 ? '▲' : tick?.dir < 0 ? '▼' : '');
    setText(cells.bidText, tick ? price(symbol, tick.bid) : NONE);
    setText(cells.ask, tick ? price(symbol, tick.ask) : NONE);
    setText(cells.gap, tick ? spread(tick) : NONE);
    const date = tick && day(tick.ms);
    setText(cells.time, !tick ? NONE : date === today ? clock(tick.ms) : date);
    cells.time.title = tick ? tr`${date} ${clock(tick.ms)} waktu server` : '';
    cells.remove.disabled = saving || !isLive();
  }
  $('add').disabled = !isLive();
  $('watch-empty').hidden = symbols.length > 0;
  setText($('watch-empty'), isLive() ? tr('Watchlist masih kosong. Pilih Tambah simbol untuk mulai.') : tr('Menunggu koneksi.'));
}

/** The watchlist as a menu under the symbol of the chart. */
function drawSymbolList() {
  const list = $('symbol-list');
  const { symbols } = status;
  $('symbol-open').disabled = !symbols.length;
  if (!symbols.length) list.hidePopover();
  if ([...list.children].map(({ value }) => value).join() !== symbols.join()) {
    list.replaceChildren(...symbols.map((symbol) => {
      const button = el('button');
      button.type = 'button';
      button.value = symbol;
      button.append(el('b', symbol), el('span', '', 'n'));
      button.onclick = () => {
        list.hidePopover();
        chooseSymbol(symbol);
      };
      return button;
    }));
  }
  for (const button of list.children) {
    const tick = ticks.get(button.value);
    button.setAttribute('aria-pressed', button.value === selected);
    setText(button.lastChild, tick ? price(button.value, tick.bid) : NONE);
  }
}

$('symbol-list').addEventListener('beforetoggle', ({ newState }) => {
  if (newState === 'closed') quiet(); // The closing click goes on to what lies under the pointer.
});

$('symbol-list').addEventListener('toggle', ({ newState }) => {
  if (newState !== 'open') return;
  const list = $('symbol-list');
  const { left, bottom } = $('symbol-open').getBoundingClientRect();
  const { clientWidth: width, clientHeight: height } = document.documentElement;
  list.style.maxHeight = `${height - 24}px`;
  list.style.left = `${Math.max(12, Math.min(left, width - 12 - list.offsetWidth))}px`;
  list.style.top = `${Math.max(12, Math.min(bottom + 4, height - 12 - list.offsetHeight))}px`;
  (list.querySelector('[aria-pressed=true]') ?? list.firstChild)?.focus();
});

$('symbol-list').onkeydown = (event) => {
  const step = { ArrowDown: 'nextSibling', ArrowUp: 'previousSibling' }[event.key];
  if (!step) return;
  event.preventDefault();
  document.activeElement[step]?.focus?.();
};

// Fixed in place, so it would come loose from its button.
for (const type of ['scroll', 'resize']) addEventListener(type, () => $('symbol-list').hidePopover());

/** Enlarges the two pip digits, as the MT5 quote panels do. */
function drawQuote(node, symbol, value) {
  const text = value === undefined ? NONE : price(symbol, value);
  const digits = infos.get(symbol)?.digits;
  // `digits` can arrive after the price and leave the text as it was.
  if (node.textContent === text && node.dataset.digits === String(digits)) return;
  node.dataset.digits = digits;
  node.classList.toggle('wait', value === undefined);
  if (value === undefined || !(digits >= 2)) {
    node.textContent = text;
    return;
  }
  const end = text.length - (digits === 3 || digits === 5 ? 1 : 0);
  node.replaceChildren(text.slice(0, end - 2), el('span', text.slice(end - 2, end), 'pip'), text.slice(end));
}

function drawChartPane() {
  const tick = ticks.get(selected);
  setText($('chart-symbol'), selected ?? tr('Grafik'));
  drawSymbolList();
  $('chart-symbol').title = infos.get(selected)?.desc ?? '';
  drawQuote($('quote-bid'), selected, tick?.bid);
  drawQuote($('quote-ask'), selected, tick?.ask);
  const points = tick ? spread(tick) : NONE;
  setText($('chart-spread').firstElementChild, points === NONE ? NONE : tr`${points} poin (${price(selected, tick.ask - tick.bid)})`);
  drawTimeframes();
  $('chart').classList.toggle('stale', !fresh);
  let message = chartMessage;
  if (!isLive() && shown) message = tr('Grafik berhenti. Data ini berasal dari sebelum koneksi putus.');
  else if (isLive() && !selected) message = tr('Tambah simbol ke watchlist untuk melihat grafik.');
  $('chart-message').hidden = !message;
  setText($('chart-message'), message);
}

const drawn = {}; // table -> what it shows now
const tableRows = { positions: new Map(), orders: new Map() }; // ticket -> row

/** Keeps the rows: replacing them would swallow clicks and keyboard focus. */
function drawTable(id, items, none, cells) {
  const state = [items, infos, isLive(), busy];
  if (drawn[id]?.every((value, i) => value === state[i])) return;
  drawn[id] = state;
  $(`${id}-count`).textContent = items?.length ? items.length : '';
  const body = $(`${id}-rows`);
  const kept = tableRows[id];
  const tickets = new Set(items?.map((item) => item.ticket));
  for (const [ticket, row] of kept) {
    if (tickets.has(ticket)) continue;
    row.remove();
    kept.delete(ticket);
    rowsMoved();
  }
  (items ?? []).forEach((item, i) => {
    const texts = cells(item);
    let row = kept.get(item.ticket);
    if (!row) {
      row = el('tr');
      row.append(...texts.map(() => el('td')), actionCell(id, item));
      kept.set(item.ticket, row);
    }
    texts.forEach(([text, className = ''], k) => {
      setText(row.children[k], text);
      row.children[k].className = className;
    });
    row.firstChild.title = tr`Tiket ${item.ticket}`;
    for (const button of row.lastChild.children) button.disabled = busy.has(item.ticket);
    if (body.children[i] !== row) {
      body.insertBefore(row, body.children[i] ?? null);
      rowsMoved();
    }
  });
  const empty = $(`${id}-empty`);
  empty.hidden = items?.length > 0;
  empty.textContent = items ? none : isLive() ? tr('Menunggu data dari MT5.') : tr('Data muncul lagi setelah koneksi pulih.');
}

// Tutup sends at once, so a click meant for one row must never reach the row that took its place.
let rowsQuietUntil = 0;
let rowsTop = 0; // where the positions table starts in the page

let rowsMove = 0;

/** `at` is when the press or click happened: after a stall its handler runs much later. */
const rowsQuiet = (at = performance.now()) => at < Math.max(rowsQuietUntil, quietUntil);

function rowsMoved() {
  const move = ++rowsMove;
  rowsQuietUntil = Infinity; // until the user can see the new place
  requestAnimationFrame(() => setTimeout(() => { // just after the paint
    if (move !== rowsMove) return;
    rowsQuietUntil = performance.now() + ROWS_QUIET_MS;
    setTimeout(draw, ROWS_QUIET_MS + 20);
  }));
}

function drawRowGuard() {
  // Anything above the table can push it, such as a longer watchlist.
  const top = Math.round($('positions').getBoundingClientRect().top + scrollY);
  if (top !== rowsTop) rowsMoved();
  rowsTop = top;
  const quiet = String(rowsQuiet());
  for (const row of tableRows.positions.values()) {
    const button = row.lastChild.lastChild;
    if (button.getAttribute('aria-disabled') !== quiet) button.setAttribute('aria-disabled', quiet);
  }
}

/** Closes on a fresh, single click. */
function guardClose(button) {
  const close = button.onclick;
  let early = false; // pressed while the rows were still moving
  button.onpointerdown = (event) => { early = rowsQuiet(event.timeStamp); };
  button.onkeydown = (event) => {
    early = false;
    if (event.repeat) event.preventDefault(); // A held Enter repeats its click.
  };
  button.onclick = (event) => {
    // `detail` counts quick clicks on one spot, also when the row under it changed.
    if (!early && event.detail <= 1 && !rowsQuiet(event.timeStamp)) close();
  };
}

function actionCell(id, { ticket, s, type }) {
  const cell = el('td', '', 'act');
  const add = (text, label, start) => {
    const button = el('button', text);
    button.type = 'button';
    button.setAttribute('aria-label', tr`${text} ${label} ${s}, tiket ${ticket}`);
    button.onclick = () => {
      const item = find(id, ticket);
      if (item && canTrade() && !busy.has(ticket)) start(item);
    };
    cell.append(button);
  };
  if (id === 'positions') {
    add(tr('Ubah'), tr('SL dan TP posisi'), editPosition);
    add(tr('Tutup'), tr('posisi'), closePosition);
    guardClose(cell.lastChild);
  } else {
    // A stop limit order has a second price, so the EA refuses to change it.
    if (!type.endsWith('stop_limit')) add(tr('Ubah'), 'order', editOrder);
    add(tr('Batalkan'), 'order', cancelOrder);
  }
  return cell;
}

const find = (id, ticket) => (id === 'positions' ? positions : orders)?.find((item) => item.ticket === ticket);

const direction = (buy, text) => [`${buy ? '▲' : '▼'} ${text}`, buy ? 'up' : 'down'];
const sideName = (side) => (side === 'buy' ? 'Buy' : 'Sell');

function typeName(type) {
  const text = type.replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const signed = (value) => `${value > 0 ? '+' : ''}${money(value)}`;

function positionCells(p) {
  return [
    [p.s], direction(p.side === 'buy', sideName(p.side)), [volume(p.vol), 'n'],
    [signed(p.profit), `n ${p.profit > 0 ? 'up' : p.profit < 0 ? 'down' : ''}`],
    [price(p.s, p.open), 'n'], [level(p.s, p.sl), 'n'], [level(p.s, p.tp), 'n'],
    [`${day(p.ms)} ${clock(p.ms).slice(0, 5)}`, 'n time'], [String(p.ticket), 'n id'],
  ];
}

function orderCells(o) {
  return [
    [o.s], direction(o.type.startsWith('buy'), typeName(o.type)), [volume(o.vol), 'n'],
    [price(o.s, o.price), 'n'], [level(o.s, o.sl), 'n'], [level(o.s, o.tp), 'n'],
    [`${day(o.ms)} ${clock(o.ms).slice(0, 5)}`, 'n time'], [String(o.ticket), 'n id'],
  ];
}

// ---- History: closed positions, in the place of the two tables ----

const PERIODS = [['today', tr('Hari ini'), 1], ['7', tr('7 hari'), 7], ['30', tr('30 hari'), 30], ['90', tr('90 hari'), 90]];
const DEFAULT_PERIOD = '7';
const HISTORY_COUNT = 500;
const CLOSING_MS = 20000; // a fresh closing is looked for this long
const CLOSED_BY = { sl: 'SL', tp: 'TP', so: 'Stop out' };

let historyOpen = false;
let historyPeriod = DEFAULT_PERIOD;
let history = null; // the answer for historyPeriod
let historyError = '';
let historyLoading = false;
let historyJob = 0; // Answers to older requests are ignored.
let historyTimer;
let closings = []; // { ticket, vol, after, at }: closed volume that the history must show, not seen there yet

const serverNow = () => performance.now() + serverOffset;
const serverDay = (ms) => Math.floor(ms / 86400000);

function clearHistory() {
  historyJob++;
  clearTimeout(historyTimer);
  history = null;
  historyError = '';
  historyLoading = false;
  closings = [];
}

/** Remembers what closed: its deal can arrive after the positions event. */
function noteClosings(before, now) {
  let found = false;
  for (const { ticket, vol } of before ?? []) {
    const closed = vol - (now.find((p) => p.ticket === ticket)?.vol ?? 0);
    if (closed < 1e-8) continue;
    found = true;
    const known = closings.find((c) => c.ticket === ticket)?.vol ?? history?.items.find((item) => item.ticket === ticket)?.vol ?? 0;
    closings = closings.filter((c) => c.ticket !== ticket);
    // Five seconds for a late event and unequal clocks.
    closings.push({ ticket, vol: known + closed, after: serverNow() - 5000, at: performance.now() });
  }
  if (!found) return;
  clearTimeout(historyTimer); // Closings often come in a row.
  historyTimer = setTimeout(loadHistory, 300);
}

async function loadHistory() {
  clearTimeout(historyTimer);
  const job = ++historyJob;
  historyLoading = historyOpen && isLive();
  draw();
  if (!historyLoading) return;
  const days = PERIODS.find(([id]) => id === historyPeriod)[2];
  try {
    const answer = await api(`/api/history?${new URLSearchParams({ days, count: HISTORY_COUNT })}`);
    if (job !== historyJob) return;
    history = answer;
    historyError = '';
  } catch (e) {
    if (job !== historyJob) return;
    historyError = tr`Histori belum termuat. ${explain(e)}`;
  }
  historyLoading = false;
  closings = closings.filter(({ ticket, vol, after, at }) => performance.now() - at < CLOSING_MS
    && !history?.items.some((item) => item.ticket === ticket && item.vol > vol - 1e-8 && item.close_ms >= after));
  if (closings.length) historyTimer = setTimeout(loadHistory, performance.now() - closings.at(-1).at < 5000 ? 1000 : 4000);
  draw();
}

function showView(name) {
  historyOpen = name === 'history';
  $('app').dataset.view = name;
  $('view-positions').setAttribute('aria-pressed', !historyOpen);
  $('view-history').setAttribute('aria-pressed', historyOpen);
  $('positions-pane').hidden = historyOpen;
  $('history-pane').hidden = $('history-bar').hidden = !historyOpen;
  $('history-rows').replaceChildren();
  $('history-sum').replaceChildren();
  rowsMoved();
  loadHistory();
}

$('view-positions').onclick = () => { if (historyOpen) showView('positions'); };
$('view-history').onclick = () => { if (!historyOpen) showView('history'); };
$('history-retry').onclick = loadHistory;

for (const [id, text] of PERIODS) {
  const button = el('button', text);
  button.type = 'button';
  button.value = id;
  button.onclick = () => {
    if (historyPeriod === id) return;
    historyPeriod = id;
    history = null; // Never an old period under a new name.
    historyError = '';
    loadHistory();
  };
  $('history-periods').append(button);
}

function historyRow(item) {
  const { ticket, s, side, vol, open, close, open_ms: openMs, close_ms: closeMs, by, swap, fee, profit } = item;
  // An average can have more decimals, and an old symbol can be gone from the list.
  const at = (value) => (value === 0 ? NONE : infos.has(s) ? price(s, value) : String(Number(value.toFixed(5))));
  const time = (ms) => (ms === 0 ? NONE : `${day(ms)} ${clock(ms).slice(0, 5)}`);
  const cells = [
    [s], direction(side === 'buy', sideName(side)), [volume(vol), 'n'],
    [time(openMs), 'n'], [at(open), 'n'], [time(closeMs), 'n'], [at(close), 'n'], [CLOSED_BY[by] ?? NONE],
    [signed(swap), 'n'], [signed(fee), 'n'], [signed(profit), `n ${profit > 0 ? 'up' : profit < 0 ? 'down' : ''}`], [String(ticket), 'n'],
  ].map(([text, className = '']) => el('td', text, className));
  cells.forEach((cell) => cell.setAttribute('role', 'cell'));
  if (openMs) cells[3].title = tr`${clock(openMs)} waktu server`;
  if (closeMs) cells[5].title = tr`${clock(closeMs)} waktu server`;
  const row = el('tr');
  row.setAttribute('role', 'row');
  row.append(...cells);
  return row;
}

function drawHistory() {
  const today = serverDay(serverNow());
  const state = [historyOpen, historyPeriod, history, historyError, historyLoading, today, infos, isLive(), status.hello?.currency];
  if (drawn.history?.every((value, i) => Object.is(value, state[i]))) return;
  drawn.history = state;
  if (!historyOpen) return;

  for (const button of $('history-periods').children) button.setAttribute('aria-pressed', button.value === historyPeriod);
  // The server's "1 day" is the last 24 hours.
  const all = history?.items ?? [];
  const items = historyPeriod === 'today' ? all.filter(({ close_ms: ms }) => serverDay(ms) === today) : all;
  $('history-rows').replaceChildren(...items.map(historyRow));
  $('history-rows').parentElement.hidden = items.length === 0;

  const results = items.map(({ profit, swap, fee }) => Math.round((profit + swap + fee) * 100) / 100);
  const net = results.reduce((sum, value) => sum + value, 0);
  const won = results.filter((value) => value > 0).length;
  const lost = results.filter((value) => value < 0).length;
  const even = results.length - won - lost;
  $('history-sum').replaceChildren(...(items.length ? [
    tr`${items.length} posisi, hasil bersih `,
    el('b', `${signed(net)} ${status.hello?.currency ?? ''}`.trim(), net > 0 ? 'up' : net < 0 ? 'down' : ''),
    tr`, ${won} untung, ${lost} rugi${even ? tr`, ${even} impas` : ''}`,
  ] : []));
  $('history-sum').title = tr('Hasil bersih = profit + swap + biaya');
  // For today the cut matters only when it fell within today.
  const cut = history?.more === true && items.length === all.length;
  $('history-note').hidden = !cut;
  setText($('history-note'), cut ? tr`Daftar dan total ini hanya mencakup ${items.length} posisi terbaru. Posisi yang lebih lama di periode ini tidak ikut terhitung.` : '');
  setText($('history-error'), historyError);
  $('history-retry').hidden = !historyError || historyLoading;
  const empty = $('history-empty');
  empty.hidden = items.length > 0 || historyError !== '';
  setText(empty, !isLive() ? tr('Histori muncul lagi setelah koneksi pulih.') : !history ? tr('Memuat histori.')
    : historyPeriod === 'today' ? tr('Belum ada posisi yang tutup hari ini.') : tr`Belum ada posisi yang tutup dalam ${historyPeriod} hari terakhir.`);
}

// ---- Trade input ----

const decimals = (value) => (String(value).split('.')[1] ?? '').length;

/** Both "," and "." separate decimals. Anything else, such as 1.234,5, is NaN: never guess. */
function parseNumber(text) {
  return /^\d+([.,]\d+)?$/.test(text) ? Number(text.replace(',', '.')) : NaN;
}

function fieldError(id, text) {
  setText($(`${id}-error`), text);
  $(id).setAttribute('aria-invalid', text !== '');
}

/** A price field: its value, 0 when empty, or NaN with the message shown. */
function readPrice(id, digits, required = false) {
  const text = $(id).value.trim();
  const value = text === '' ? 0 : parseNumber(text);
  let error = '';
  if (Number.isNaN(value)) error = tr('Tulis angka dengan satu tanda desimal, misalnya 1234.5.');
  // Also catches a thousands separator: 2.650 for gold.
  else if ((text.split(/[.,]/)[1] ?? '').length > digits) error = tr`Harga simbol ini memakai paling banyak ${digits} angka desimal.`;
  else if (required && value === 0) error = tr('Isi harga order.');
  fieldError(id, error);
  return error ? NaN : value;
}

function readVolume({ vol_min: min, vol_max: max, vol_step: step }) {
  const value = parseNumber($('vol').value.trim());
  let error = '';
  if (Number.isNaN(value)) error = tr('Tulis angka dengan satu tanda desimal, misalnya 0.10.');
  else if (value < min - 1e-8 || value > max + 1e-8) error = tr`Volume simbol ini antara ${min} dan ${max}.`;
  else if (Math.abs(value / step - Math.round(value / step)) >= 1e-6) error = tr`Volume harus kelipatan ${step}.`;
  fieldError('vol', error);
  return error ? NaN : value;
}

/** Messages for SL and TP on the wrong side of `base`, the price they count from. */
function levelErrors(symbol, buy, base, name, sl, tp) {
  const at = `${price(symbol, base)} (${name})`;
  const text = (what, below) => tr`${what} untuk ${buy ? 'Buy' : 'Sell'} harus di ${below ? tr('bawah') : tr('atas')} ${at}.`;
  return {
    sl: sl !== 0 && (buy ? sl >= base : sl <= base) ? text('SL', buy) : '',
    tp: tp !== 0 && (buy ? tp <= base : tp >= base) ? text('TP', !buy) : '',
  };
}

function priceError(symbol, buy, limit, value, { bid, ask }) {
  const market = buy ? ask : bid;
  const below = buy === limit;
  if (below ? value < market : value > market) return '';
  return tr`Harga ${buy ? 'Buy' : 'Sell'} ${limit ? 'limit' : 'stop'} harus di ${below ? tr('bawah') : tr('atas')} ${price(symbol, market)} (${buy ? 'Ask' : 'Bid'}).`;
}

/** Everything in an open request that depends on the live price. */
function openErrors({ s, side, type, price: at, sl, tp }) {
  const tick = ticks.get(s);
  const buy = side === 'buy';
  if (type === 'market') return { price: '', ...levelErrors(s, buy, buy ? tick.bid : tick.ask, buy ? 'Bid' : 'Ask', sl, tp) };
  return { price: priceError(s, buy, type === 'limit', at, tick), ...levelErrors(s, buy, at, tr('harga order'), sl, tp) };
}

/** Identifies one user action, so mt5d can drop a duplicate. randomUUID is missing on plain http. */
const newKey = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

// ---- Order ticket ----

let orderType = 'market';
let ticketSymbol = null; // The symbol that the typed numbers belong to.
let ticketReady = false; // The default volume is filled in.
let sending = ''; // The side whose order is on its way.
let quietUntil = 0;

/** Keeps the second half of a double click, or a click aimed at what was there before, from sending. */
function quiet() {
  quietUntil = performance.now() + QUIET_MS;
}

function syncTicket() {
  if (ticketSymbol !== selected) {
    ticketSymbol = selected;
    ticketReady = false;
    quiet();
    for (const id of ['vol', 'price', 'sl', 'tp']) {
      $(id).value = '';
      fieldError(id, '');
    }
  }
  const info = infos.get(selected);
  if (!ticketReady && info) {
    ticketReady = true;
    $('vol').value = volume(info.vol_min);
  }
}

function drawTicket() {
  syncTicket();
  $('app').toggleAttribute('data-trading', canTrade());
  const { hello } = status;
  const off =
    !isLive() ? tr('Order bisa dikirim lagi setelah koneksi pulih.') :
    !hello.demo ? tr('Trading mati karena akun ini bukan akun demo.') :
    !status.trading ? tr('Trading mati. Isi MT5_TRADING=1 di .env, lalu jalankan ulang server untuk menyalakannya.') :
    !selected ? tr('Pilih simbol di watchlist untuk membuat order.') : '';
  setText($('ticket-title'), selected && !off ? `Order ${selected}` : 'Order');
  setText($('ticket-off'), off);
  $('ticket-off').hidden = !off;
  const wasOff = $('ticket-form').hidden;
  $('ticket-form').hidden = $('ticket-types').hidden = off !== '';
  $('order-bar').hidden = off !== '' || !panelShut();
  if (off) return;
  if (wasOff) quiet();

  const market = orderType === 'market';
  $('ticket-form').toggleAttribute('data-market', market);
  $('price-field').hidden = market;
  for (const button of $('ticket-types').children) button.setAttribute('aria-pressed', button.value === orderType);
  const tick = ticks.get(selected);
  const points = tick ? spread(tick) : NONE;
  setText($('spread').firstElementChild, points);
  $('spread').setAttribute('aria-label', points === NONE ? tr('Spread belum ada') : tr`Spread ${points} poin`);
  for (const [side, quote] of [['sell', tick?.bid], ['buy', tick?.ask]]) {
    for (const [button, type] of [[$(side), orderType], [$(`bar-${side}`), 'market']]) {
      const [name, at] = button.children;
      setText(name, `${side === 'buy' ? '▲' : '▼'} ${sideName(side)}${type === 'market' ? '' : ` ${type}`}`);
      setText(at, sending === side ? tr('Mengirim') : quote === undefined ? NONE : price(selected, quote));
      button.disabled = !tick || !infos.has(selected);
      // Not `disabled` while sending: that would drop the keyboard focus.
      button.setAttribute('aria-disabled', sending !== '');
      button.toggleAttribute('data-sending', sending === side);
    }
  }
  drawBar(points);
}

/** The bar over the chart shows what the ticket holds: the volume, and an SL and TP that it would send. */
function drawBar(points) {
  setText($('bar-spread'), points === NONE ? 'Spread —' : tr`Spread ${points} poin`);
  if ($('bar-vol').value !== $('vol').value) $('bar-vol').value = $('vol').value;
  const [sl, tp] = ['sl', 'tp'].map((id) => $(id).value.trim());
  $('bar-levels').hidden = !sl && !tp;
  setText($('bar-levels').firstElementChild, [sl && `SL ${sl}`, tp && `TP ${tp}`].filter(Boolean).join(' '));
  const error = ['vol', 'sl', 'tp'].map((id) => $(`${id}-error`).textContent).filter(Boolean).join(' ');
  setText($('bar-error'), error);
  $('bar-vol').setAttribute('aria-invalid', $('vol-error').textContent !== '');
}

for (const [type, name] of [['market', 'Market'], ['limit', 'Limit'], ['stop', 'Stop']]) {
  const button = el('button', name);
  button.type = 'button';
  button.value = type;
  button.onclick = () => {
    orderType = type;
    for (const id of ['price', 'sl', 'tp']) fieldError(id, '');
    draw();
  };
  $('ticket-types').append(button);
}

for (const id of ['vol', 'price', 'sl', 'tp', 'new-price', 'new-sl', 'new-tp']) {
  $(id).oninput = () => {
    fieldError(id, '');
    draw();
  };
}
$('bar-vol').oninput = () => {
  $('vol').value = $('bar-vol').value;
  $('vol').oninput();
};
$('bar-clear').onclick = () => {
  for (const id of ['sl', 'tp']) {
    $(id).value = '';
    fieldError(id, '');
  }
  quiet();
  $('bar-vol').focus(); // This button goes away.
  draw();
};

function stepVolume(direction) {
  const info = infos.get(selected);
  if (!info) return;
  const { vol_min: min, vol_max: max, vol_step: step } = info;
  const now = parseNumber($('vol').value.trim());
  const next = Number.isNaN(now) ? min : Math.min(max, Math.max(min, (Math.round(now / step) + direction) * step));
  $('vol').value = volume(Number(next.toFixed(Math.max(decimals(step), decimals(min)))));
  fieldError('vol', '');
  draw();
}
for (const id of ['vol', 'bar-vol']) {
  $(`${id}-down`).onclick = () => stepVolume(-1);
  $(`${id}-up`).onclick = () => stepVolume(1);
}

/**
 * Like one-click trading in MT5: after the agreement a click sends at once. From the bar it is
 * always a market order, with the SL and TP of the ticket, which the bar shows.
 */
async function clickSide(side, type = orderType) {
  syncTicket();
  const s = selected;
  const info = infos.get(s);
  if (!canTrade() || !info || !ticks.has(s) || sending || performance.now() < quietUntil) return;
  if (!localStorage.getItem(ONE_CLICK_KEY)) return askAgreement();

  const fromBar = panelShut();
  const market = type === 'market';
  const body = {
    key: newKey(), s, side, type,
    vol: readVolume(info),
    price: market ? 0 : readPrice('price', info.digits, true),
    sl: readPrice('sl', info.digits),
    tp: readPrice('tp', info.digits),
  };
  if (!Object.values(body).some(Number.isNaN)) {
    for (const [id, error] of Object.entries(openErrors(body))) fieldError(id, error);
  }
  const wrong = ['vol', 'price', 'sl', 'tp'].find((id) => (id !== 'price' || !market) && $(`${id}-error`).textContent);
  if (wrong) {
    draw();
    if (!fromBar) $(wrong).focus();
    else if (wrong === 'vol') $('bar-vol').focus();
    return;
  }

  sending = side;
  draw();
  const pause = new Promise((resolve) => setTimeout(resolve, QUIET_MS));
  const name = market ? sideName(side) : `${sideName(side)} ${type}`;
  notify(...await send({
    kind: 'open', method: 'POST', path: '/api/orders', label: `${name} ${volume(body.vol)} ${s}`,
    done: (data) => tr`${filled(name, body.vol, data, s)} ${market ? tr('terbuka') : tr('terpasang')} di ${price(s, data.price)}, tiket ${data.ticket}.`,
  }, body));
  await pause;
  sending = '';
  draw();
}

for (const side of ['sell', 'buy']) {
  $(side).onclick = () => clickSide(side);
  $(`bar-${side}`).onclick = () => clickSide(side, 'market');
  // A held Enter repeats its click.
  for (const id of [side, `bar-${side}`]) $(id).onkeydown = (event) => { if (event.repeat) event.preventDefault(); };
}

// ---- The panel with the watchlist and the ticket ----

const oneColumn = matchMedia('(max-width: 759px)'); // There the panel has no edge to slide to.
let panelTimer;

const panelShut = () => $('app').dataset.panel === 'closed';

/** `held` keeps the opened panel inert for that long: a second click on the handle lands in it. */
function showPanel(held = 0) {
  const shut = localStorage.getItem(PANEL_KEY) === 'closed' && !oneColumn.matches;
  clearTimeout(panelTimer);
  const inert = (on) => { for (const id of ['watch', 'ticket']) $(id).inert = on; };
  inert(shut || held > 0);
  if (!shut && held) panelTimer = setTimeout(inert, held, false);
  $('app').dataset.panel = shut ? 'closed' : 'open';
  $('panel-toggle').setAttribute('aria-expanded', !shut);
  $('panel-toggle').title = shut ? tr('Buka panel') : tr('Tutup panel');
  setText($('panel-mark'), shut ? '›' : '‹');
  if (shut) for (const box of $('notices').querySelectorAll('.notice.ok')) expire(box);
  quiet(); // The buttons moved.
  indicators.layout();
  draw();
}

$('panel-toggle').onclick = () => {
  localStorage.setItem(PANEL_KEY, panelShut() ? 'open' : 'closed');
  showPanel(QUIET_MS);
};
oneColumn.addEventListener('change', () => showPanel());

// ---- Phones: the tabs at the bottom show one screen at a time ----

/** The Histori tab is the Histori view of the positions, so the two always agree on phones. */
function showTab(name) {
  $('app').dataset.tab = name;
  localStorage.setItem(TAB_KEY, name);
  for (const button of $('tabs').children) button.toggleAttribute('aria-current', button.value === name);
  if (oneColumn.matches && historyOpen !== (name === 'history')) showView(name === 'history' ? 'history' : 'positions');
  quiet(); // The buttons moved.
  window.scrollTo(0, 0);
  draw();
}

function drawTabCount() {
  const count = positions?.length || 0;
  setText($('tab-count'), count || '');
  $('tabs').querySelector('[value=trade]').setAttribute('aria-label', count ? tr`Trade, ${count} posisi terbuka` : 'Trade');
}

for (const button of $('tabs').children) button.onclick = () => showTab(button.value);
oneColumn.addEventListener('change', () => showTab($('app').dataset.tab));
showTab(['watch', 'chart', 'trade', 'history'].includes(localStorage.getItem(TAB_KEY)) ? localStorage.getItem(TAB_KEY) : 'chart');

// The legend and the trade labels go around the bar.
new ResizeObserver(() => {
  const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = $('order-bar');
  barBox = width ? { x, y, width, height } : null;
  indicators.layout();
  repaintLabels();
}).observe($('order-bar'));

function askAgreement() {
  $('agree-go').disabled = true;
  $('agree').showModal();
  $('agree-back').focus();
  setTimeout(() => { $('agree-go').disabled = false; }, ARM_MS);
}

$('agree-back').onclick = () => closeDialog('agree');
$('agree-go').onclick = () => {
  localStorage.setItem(ONE_CLICK_KEY, '1');
  closeDialog('agree');
  notify('ok', tr('Trading sekali klik aktif.'), tr('Klik tombol pilihanmu sekali lagi untuk mengirim.'));
};

/** A double click that closes a dialog must not reach the buttons behind it. */
function closeDialog(id) {
  $(id).close();
  quiet();
}
// Escape closes without closeDialog.
for (const id of ['agree', 'trade', 'picker']) $(id).addEventListener('close', quiet);

const levelText = (symbol, value) => (value === 0 ? tr('kosong') : price(symbol, value));

/** A broker can fill less than was asked. */
function filled(name, asked, data, symbol) {
  const part = Math.abs(data.vol - asked) > 1e-8 ? tr` (dari ${volume(asked)})` : '';
  return `${name} ${volume(data.vol)}${part} ${symbol}`;
}

// ---- Actions on positions and orders ----

/** Like one-click trading in MT5: closes the whole position at once. */
async function closePosition({ ticket, s, side, vol }) {
  if (!localStorage.getItem(ONE_CLICK_KEY)) return askAgreement();
  rowsMoved(); // The second half of a double click.
  setBusy(ticket, true);
  const button = tableRows.positions.get(ticket).lastChild.lastChild;
  button.textContent = tr('Proses');
  draw();
  const notice = await send({
    kind: 'positions', method: 'POST', path: `/api/positions/${ticket}/close`,
    label: tr`Penutupan ${sideName(side)} ${volume(vol)} ${s}`,
    done: (data) => tr`Posisi ${filled(sideName(side), vol, data, s)} tutup di ${price(s, data.price)}.`,
    // The volume on screen instead of 0 (all): a position that just grew must not close further.
  }, { key: newKey(), vol });
  notify(...notice);
  if (notice[0] === 'ok') await settled('positions', ticket, 'vol', vol);
  button.textContent = tr('Tutup');
  setBusy(ticket, false);
  draw();
}

// ---- Closing many positions: one request per ticket, sent at most once ----

// The EA takes one request per timer event and refuses a trade that waited 1.5 seconds. A
// browser opens six connections to a server, so this also leaves room for a Buy or a Sell.
const BULK_PARALLEL = 4;
const BULK_STOP_CODES = [10, 10027]; // not a demo account, or trading is off in MT5
const BULK_CHOICES = [
  [tr('Tutup semua posisi'), () => true],
  [tr('Tutup posisi untung'), ({ profit }) => profit > 0],
  [tr('Tutup posisi rugi'), ({ profit }) => profit < 0],
];

let bulk = null; // { total, done, stopped } while it runs
let bulkArmed = Infinity; // The choices ignore clicks made before this.

const bulkChoices = BULK_CHOICES.map(([name, test]) => {
  const button = el('button');
  button.type = 'button';
  button.append(el('b', name), el('i', '', 'n'), el('span'));
  $('bulk-choices').append(button);
  const choice = { button, test, items: [] }; // `items` as shown
  button.onclick = (event) => {
    if (event.detail > 1 || event.timeStamp < bulkArmed || !choice.items.length) return;
    closeMany(choice.items);
  };
  button.onkeydown = (event) => { if (event.repeat && event.key === 'Enter') event.preventDefault(); };
  return choice;
});

function drawBulk() {
  const open = $('bulk-open');
  open.hidden = historyOpen || !canTrade() || !(bulk || positions?.length);
  setText(open, bulk ? tr`Menutup ${bulk.done} dari ${bulk.total}` : tr('Tutup massal'));
  open.setAttribute('aria-disabled', bulk !== null);
  if (open.hidden || bulk) $('bulk').hidePopover();
  for (const choice of bulkChoices) {
    choice.items = open.hidden || bulk ? [] : positions.filter(choice.test);
    const [, sum, count] = choice.button.children;
    const total = choice.items.reduce((all, { profit }) => all + profit, 0);
    setText(count, tr`${choice.items.length} posisi`);
    setText(sum, choice.items.length ? `${signed(total)} ${status.hello?.currency ?? ''}`.trim() : NONE);
    sum.className = `n ${total > 0 ? 'up' : total < 0 ? 'down' : ''}`;
    choice.button.setAttribute('aria-disabled', choice.items.length === 0);
  }
}

$('bulk').addEventListener('beforetoggle', (event) => {
  if (event.newState === 'closed') quiet(); // The closing click goes on to what lies under the pointer.
  else if (bulk) event.preventDefault();
  else bulkArmed = Infinity;
});

$('bulk').addEventListener('toggle', ({ newState }) => {
  if (newState !== 'open') return;
  bulkArmed = performance.now() + ARM_MS;
  const menu = $('bulk');
  const { top, bottom, right } = $('bulk-open').getBoundingClientRect();
  const { clientWidth: width, clientHeight: height } = document.documentElement;
  // Beside the button, never over it: a double click must not reach a choice.
  const below = height - bottom >= menu.offsetHeight + 16 || height - bottom >= top;
  menu.style.maxHeight = `${(below ? height - bottom : top) - 16}px`;
  menu.style.left = `${Math.max(12, Math.min(right, width - 12) - menu.offsetWidth)}px`;
  menu.style.top = `${below ? bottom + 4 : top - 4 - menu.offsetHeight}px`;
  menu.focus({ preventScroll: true }); // Not a choice: a second Enter must not send.
});

$('bulk').onkeydown = (event) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (!step) return;
  event.preventDefault();
  const buttons = bulkChoices.map(({ button }) => button);
  const at = buttons.indexOf(document.activeElement);
  buttons[at < 0 ? (step > 0 ? 0 : 2) : (at + step + 3) % 3].focus();
};

// Fixed in place, so it would come loose from its button.
for (const type of ['scroll', 'resize']) addEventListener(type, () => $('bulk').hidePopover());

/** Closes exactly these positions, with the volumes shown at the click. */
async function closeMany(items) {
  if (bulk || !canTrade()) return;
  $('bulk').hidePopover();
  if (!localStorage.getItem(ONE_CLICK_KEY)) return askAgreement();
  const run = { total: items.length, done: 0, stopped: false };
  bulk = run;
  rowsMoved();
  draw();
  const queue = [...items];
  const closed = [], partly = [], skipped = [], unsent = [], unknown = [];
  const refused = new Map(); // reason -> tickets

  const closeOne = async ({ ticket, vol }) => {
    if (!find('positions', ticket) || busy.has(ticket)) return skipped.push(ticket);
    setBusy(ticket, true);
    draw();
    let done = false;
    try {
      const data = await api(`/api/positions/${ticket}/close`, { method: 'POST', body: JSON.stringify({ key: newKey(), vol }), timeout: TRADE_TIMEOUT_MS });
      done = true;
      (data.vol < vol - 1e-8 ? partly : closed).push(ticket);
    } catch (e) {
      const [kind, , text] = failure(e, { kind: 'positions', label: '' });
      if (e.outcome === 'not_sent' || e.status === 401) {
        unsent.push(ticket);
        run.stopped = true;
      } else if (kind === 'unknown') unknown.push(ticket);
      else if (e.code === 12) skipped.push(ticket); // It closed by itself just before.
      else {
        const reason = text.slice(2); // after the empty label
        refused.set(reason, [...refused.get(reason) ?? [], ticket]);
        if (BULK_STOP_CODES.includes(e.code)) run.stopped = true;
      }
    }
    // Not awaited: the next position must not wait for the event of this one.
    (done ? settled('positions', ticket, 'vol', vol) : Promise.resolve()).then(() => {
      setBusy(ticket, false);
      draw();
    });
  };
  await Promise.all(Array.from({ length: BULK_PARALLEL }, async () => {
    while (queue.length && !run.stopped && canTrade()) {
      await closeOne(queue.shift());
      run.done++;
      draw();
    }
  }));
  bulk = null;
  unsent.push(...queue.map(({ ticket }) => ticket));

  const which = (tickets) => tr`(tiket ${tickets.slice(0, 5).join(', ')}${tickets.length > 5 ? tr`, dan ${tickets.length - 5} lagi` : ''})`;
  const parts = [tr`${closed.length} dari ${run.total} posisi tertutup.`];
  if (partly.length) parts.push(tr`${partly.length} baru tertutup sebagian ${which(partly)}.`);
  for (const [reason, tickets] of refused) parts.push(tr`${tickets.length} ditolak ${which(tickets)}: ${reason}`);
  if (unknown.length) parts.push(tr`${unknown.length} belum pasti ${which(unknown)}. Periksa Posisi terbuka sebelum mencoba lagi.`);
  if (unsent.length) parts.push(tr`${unsent.length} belum terkirim karena MT5 terputus, sibuk, atau tradingnya mati.`);
  if (skipped.length) parts.push(tr`${skipped.length} dilewati karena sudah tutup atau sedang diproses.`);
  if (closed.length || partly.length) parts.push(tr('Hasilnya ada di Histori.'));
  const trouble = refused.size || unsent.length || partly.length;
  notify(unknown.length ? 'unknown' : trouble ? 'refused' : 'ok', unsent.length ? tr('Tutup massal berhenti.') : tr('Tutup massal selesai.'), parts.join(' '));
}

function editPosition(p) {
  startTrade({
    kind: 'positions', target: p.ticket, item: p, watch: ['s', 'side', 'vol', 'sl', 'tp'],
    method: 'PUT', path: `/api/positions/${p.ticket}`, fields: ['sl', 'tp'],
    label: tr`Perubahan posisi ${p.ticket} ${p.s}`, title: tr('Ubah SL dan TP'), go: tr('Simpan SL dan TP'),
    note: tr('Kosongkan kolom untuk menghapus SL atau TP.'),
    rows: [
      [tr('Posisi'), `${sideName(p.side)} ${volume(p.vol)} ${p.s}`], [tr('Harga buka'), price(p.s, p.open)],
      [tr('SL sekarang'), levelText(p.s, p.sl)], [tr('TP sekarang'), levelText(p.s, p.tp)], [tr('Tiket'), String(p.ticket)],
    ],
    read: () => readEdit(p, p.side === 'buy'),
    done: () => tr`SL dan TP posisi ${p.ticket} ${p.s} sudah berubah.`,
  });
}

function editOrder(o) {
  startTrade({
    kind: 'orders', target: o.ticket, item: o, watch: ['s', 'type', 'vol', 'price', 'sl', 'tp'],
    method: 'PUT', path: `/api/orders/${o.ticket}`, fields: ['price', 'sl', 'tp'],
    label: tr`Perubahan order ${o.ticket} ${o.s}`, title: tr('Ubah pending order'), go: tr('Simpan perubahan'),
    note: tr('Kosongkan kolom untuk menghapus SL atau TP.'),
    rows: [
      ['Order', `${typeName(o.type)} ${volume(o.vol)} ${o.s}`], [tr('Harga sekarang'), price(o.s, o.price)],
      [tr('SL sekarang'), levelText(o.s, o.sl)], [tr('TP sekarang'), levelText(o.s, o.tp)], [tr('Tiket'), String(o.ticket)],
    ],
    read: () => readEdit(o, o.type.startsWith('buy')),
    done: () => tr`Order ${o.ticket} ${o.s} sudah berubah.`,
  });
}

/** The body for the edited values, or null with the messages shown. */
function readEdit(item, buy) {
  const { s } = item;
  const digits = infos.get(s)?.digits ?? 8;
  const order = item.type !== undefined;
  const at = order ? readPrice('new-price', digits, true) : 0;
  const sl = readPrice('new-sl', digits);
  const tp = readPrice('new-tp', digits);
  if ([at, sl, tp].some(Number.isNaN)) return null;
  const moved = order && at !== item.price;
  if (!moved && sl === item.sl && tp === item.tp) {
    fieldError('new-tp', tr('Semua nilai masih sama. Ubah salah satunya dulu.'));
    return null;
  }
  const tick = ticks.get(s); // Missing when the symbol is not in the watchlist; then the EA decides.
  if (moved && tick) fieldError('new-price', priceError(s, buy, item.type.endsWith('limit'), at, tick));
  if (order || tick) {
    // Like the EA: levels that stay as they are need no check.
    const errors = levelErrors(s, buy, order ? at : buy ? tick.bid : tick.ask, order ? tr('harga order') : buy ? 'Bid' : 'Ask',
      moved || sl !== item.sl ? sl : 0, moved || tp !== item.tp ? tp : 0);
    fieldError('new-sl', errors.sl);
    fieldError('new-tp', errors.tp);
  }
  if (['new-price', 'new-sl', 'new-tp'].some((id) => $(`${id}-error`).textContent)) return null;
  return order ? { sl, tp, price: at } : { sl, tp };
}

function cancelOrder(o) {
  const name = `${typeName(o.type)} ${volume(o.vol)} ${o.s}`;
  startTrade({
    kind: 'orders', target: o.ticket, item: o, watch: ['s', 'type', 'vol', 'price', 'sl', 'tp'],
    method: 'DELETE', path: `/api/orders/${o.ticket}`,
    label: tr`Pembatalan ${name}`, title: tr('Batalkan order ini?'), go: tr`Batalkan ${name}`,
    rows: [
      [tr('Simbol'), o.s], [tr('Tipe'), typeName(o.type)], ['Volume', volume(o.vol)], [tr('Harga'), price(o.s, o.price)],
      ['SL', levelText(o.s, o.sl)], ['TP', levelText(o.s, o.tp)], [tr('Tiket'), String(o.ticket)],
    ],
    done: () => tr`Order ${name}, tiket ${o.ticket}, sudah batal.`,
  });
}

// ---- Confirmation for positions and orders: one dialog, one request, sent at most once ----

let trade = null;
let busy = new Set(); // Tickets with a request on its way. Replaced, never changed.

/** The answer can be ahead of the event with the new value: waits for that, at most 2 seconds. */
async function settled(table, ticket, key, old) {
  for (let i = 0; i < 20 && find(table, ticket)?.[key] === old; i++) await new Promise((resolve) => setTimeout(resolve, 100));
}

function setBusy(target, on) {
  busy = new Set(busy);
  if (on) busy.add(target);
  else busy.delete(target);
}

function startTrade(next) {
  trade = { ...next, sent: false, dead: '', armed: performance.now() + ARM_MS };
  setText($('trade-title'), trade.title);
  $('trade-rows').replaceChildren(...trade.rows.flatMap(([name]) => [el('dt', name), el('dd')]));
  $('trade-error').textContent = '';
  $('trade-fields').hidden = !trade.fields;
  for (const name of ['price', 'sl', 'tp']) {
    $(`new-${name}-field`).hidden = !trade.fields?.includes(name);
    const value = trade.item?.[name];
    $(`new-${name}`).value = value ? price(trade.item.s, value) : '';
    fieldError(`new-${name}`, '');
  }
  drawTrade();
  $('trade').showModal();
  // Never the confirming button: a stray Enter goes back or does nothing.
  (trade.fields ? $(`new-${trade.fields[0]}`) : $('trade-back')).focus();
  setTimeout(draw, ARM_MS + 20);
}

/** Why the open dialog no longer matches reality, or ''. */
function tradeProblem({ kind, target, item, watch }) {
  if (!isLive()) return tr('Koneksi ke MT5 putus.');
  if (!status.trading) return tr('Trading sedang mati.');
  const name = kind === 'positions' ? tr('Posisi') : 'Order';
  const now = find(kind, target);
  if (!now) return tr`${name} ini sudah tidak ada.`;
  return watch.some((key) => now[key] !== item[key]) ? tr`${name} ini baru saja berubah.` : '';
}

/** Once outdated, a dialog stays outdated: going back to the old state does not revive it. */
function checkTrade() {
  if (trade && !trade.sent && !trade.dead) trade.dead = tradeProblem(trade);
}

function drawTrade() {
  checkTrade();
  if (!trade) return;
  const { sent, dead, armed, rows: lines, go, note = '', fields } = trade;
  // An outdated or sent dialog keeps its last numbers.
  if (!dead && !sent) {
    lines.forEach(([, value], i) => setText($('trade-rows').children[2 * i + 1], value));
  }
  setText($('trade-error'), dead && tr`${dead} Kembali, lalu mulai lagi dengan data terbaru.`);
  setText($('trade-note'), sent ? tr('Permintaan sudah dalam perjalanan ke MT5. Menutup jendela ini tidak membatalkannya.') : note);
  setText($('trade-back'), sent ? tr('Tutup jendela') : tr('Kembali'));
  setText($('trade-go'), sent ? tr('Menunggu jawaban') : go);
  $('trade-go').disabled = sent || dead !== '' || performance.now() < armed;
  for (const name of fields ?? []) $(`new-${name}`).disabled = sent || dead !== '';
}

async function fire() {
  checkTrade();
  const now = trade;
  if (!now || !$('trade').open || now.sent || now.dead || performance.now() < now.armed || busy.has(now.target)) return draw();
  const body = now.read?.();
  if (!body && now.read) return; // The fields show why.
  now.sent = true;
  setBusy(now.target, true);
  drawTrade();
  draw();

  const notice = await send(now, body);
  setBusy(now.target, false);
  if (trade === now) closeDialog('trade');
  notify(...notice);
  draw();
}

/** One request, whatever happens: a second one could open a second position. Returns the notice. */
async function send(request, body) {
  try {
    const data = await api(request.path, { method: request.method, body: body && JSON.stringify(body), timeout: TRADE_TIMEOUT_MS });
    return ['ok', tr('Berhasil.'), request.done(data)];
  } catch (e) {
    return failure(e, request);
  }
}

$('trade-go').onclick = fire;
$('trade-back').onclick = () => closeDialog('trade');
$('trade').onclose = () => { if (!$('trade').open) trade = null; };

const REFUSALS = {
  2: tr('Broker tidak mengenal simbol ini.'),
  3: tr('MT5 belum punya harga untuk simbol ini atau sedang sibuk. Coba lagi sebentar lagi.'),
  10: tr('Trading mati di MT5, atau akun ini bukan akun demo.'),
  12: tr('Tiket ini sudah tidak ada.'),
  10004: tr('Harga sudah bergeser (requote). Cek harga terbaru, lalu coba lagi.'),
  10006: tr('Broker menolak permintaan ini.'),
  10013: tr('Broker tidak mengenali permintaan ini.'),
  10014: tr('Broker tidak menerima volume ini.'),
  10015: tr('Broker tidak menerima harga ini.'),
  10016: tr('SL atau TP terlalu dekat dengan harga, atau di sisi yang salah.'),
  10018: tr('Pasar sedang tutup.'),
  10019: tr('Dana di akun kurang untuk order ini.'),
  10027: tr('Algo trading mati di MT5.'),
};
const EA_REFUSALS = { // Texts that come with code 11
  'the market is closed': tr('Pasar sedang tutup.'),
  'price is on the wrong side of the market or too close to it': tr('Harga order terlalu dekat dengan harga pasar, atau di sisi yang salah.'),
  'SL is on the wrong side or too close': tr('SL terlalu dekat dengan harga, atau di sisi yang salah.'),
  'TP is on the wrong side or too close': tr('TP terlalu dekat dengan harga, atau di sisi yang salah.'),
  'this symbol cannot be opened in this direction': tr('Broker menutup arah ini untuk simbol ini.'),
  'this order type is not allowed for this symbol': tr('Simbol ini tidak menerima tipe order ini.'),
};

function failure(error, { kind, label }) {
  const { status: http, code, outcome } = error;
  if (outcome === 'not_sent' || http === 401) {
    return ['refused', tr('Belum terkirim.'), `${label}. ${http === 403 ? tr('Trading sedang mati.') : http === 401 ? tr('Token belum cocok.') : tr('MT5 sedang terputus atau sibuk.')}`];
  }
  if (code === 10025) return ['ok', tr('Tetap sama.'), tr`${label}. Nilai baru sama dengan nilai sekarang, jadi broker tidak mengubah apa pun.`];
  const refused = outcome !== 'unknown' && (code !== undefined || (http >= 400 && http < 500));
  if (!refused) {
    return ['unknown', tr('Hasil belum pasti.'), tr`${label} mungkin sudah ${kind === 'open' ? tr('masuk ke') : tr('jalan di')} broker. Periksa Posisi terbuka dan Pending order sebelum mencoba lagi.`];
  }
  const text = error.message.replace(/^EA error \d+: /, '');
  const reason = REFUSALS[code] ?? EA_REFUSALS[text] ?? tr`Jawaban aslinya: ${text}.`;
  return ['refused', tr('Ditolak.'), `${label}. ${reason}${code === undefined ? '' : tr` (kode ${code})`}`];
}

function notify(kind, head, text) {
  const box = el('div', '', `notice ${kind}`);
  box.setAttribute('role', kind === 'ok' ? 'status' : 'alert');
  const line = el('p');
  line.append(el('b', head), ` ${text}`);
  const dismiss = el('button', '×');
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', tr('Tutup pesan'));
  dismiss.onclick = () => {
    box.remove();
    draw();
  };
  box.append(line, dismiss);
  // Unknown outcomes stay until dismissed; other messages make room for newer ones.
  for (const old of $('notices').querySelectorAll('.notice:not(.unknown)')) old.remove();
  $('notices').prepend(box);
  draw();
  if (kind === 'ok' && coversHeader()) expire(box);
}

/** Where the list of messages lies over a header instead of under the watchlist. */
const coversHeader = () => panelShut() || matchMedia('(max-width: 1279px)').matches;

const expire = (box) => setTimeout(() => box.remove(), NOTICE_MS);

new ResizeObserver(([{ target }]) => $('app').style.setProperty('--notices', `${target.offsetHeight}px`)).observe($('notices'));

// ---- Token ----

function logout(message = '') {
  sessionStorage.removeItem(TOKEN_KEY);
  token = null;
  hubAccount = null;
  clearTimeout(pollTimer);
  leave();
  $('login-error').textContent = message;
  $('login-submit').disabled = false;
  requestAnimationFrame(() => $('token').focus());
}

/** Forgets everything of the account that was open. */
function leave() {
  disconnect();
  status = { bridge: false, hello: null, symbols: [], trading: false };
  infos = new Map();
  attempt = 0;
  $('tf-list').hidePopover();
  $('symbol-list').hidePopover();
  showView('positions');
  historyPeriod = DEFAULT_PERIOD;
  closeDialog('picker');
  indicators.closeDialogs();
  views.show(null);
  for (const part of [setup, tester, experts]) part.reset();
  closeDialog('trade');
  closeDialog('agree');
  $('bulk').hidePopover();
  changed();
  loadChart(); // Nothing is selected now: empties the chart.
}

$('logout').onclick = () => (hubMode ? hubLogout() : logout());

$('login').onsubmit = (event) => {
  event.preventDefault();
  if (hubMode) return hubLogin();
  const value = $('token').value.trim();
  $('token').value = '';
  if (!/^[\x20-\x7e]+$/.test(value)) {
    $('login-error').textContent = tr('Token belum cocok. Salin ulang MT5D_TOKEN dari server.');
    return;
  }
  $('login-error').textContent = '';
  token = value;
  sessionStorage.setItem(TOKEN_KEY, token);
  link = 'connecting';
  connect();
  draw();
};

// ---- Hub: web users and their own MT5 accounts, under `mt5d hub` ----

const ACCOUNT_KEY = 'mt5d-account'; // in localStorage: the id of the account opened last
const POLL_MS = 2000; // while an account is starting
const STOP_MS = 45000; // the hub waits up to 30 seconds for a terminal to stop
const USER_NAME = /^[a-z0-9_-]{1,32}$/;
let me = null; // GET /api/me
let hubAccounts = []; // GET /api/accounts
let hubPage = 'accounts'; // or 'users'
let pollTimer;
let knownOnline = -1; // connected accounts at the last loadBrokers
let pollJob = 0;
let askAction = null;

const hubApi = (path, options = {}) => api(path, { ...options, hub: true });

/** `mt5d hub` has /api/me; a single `mt5d` does not. */
async function detect() {
  let response;
  try {
    response = await fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    setTimeout(detect, RELOAD_MS);
    return;
  }
  hubMode = response.status !== 404;
  if (!hubMode) {
    if (token) connect();
    draw();
    return;
  }
  $('token-label').textContent = tr('Password web');
  $('token-help').textContent = tr('Masukkan password web yang kamu terima dari admin. Browser mengingatnya sampai tab ini ditutup.');
  if (response.ok) return enterHub();
  token = null;
  sessionStorage.removeItem(TOKEN_KEY);
  draw();
  requestAnimationFrame(() => $('token').focus());
}

async function hubLogin() {
  const password = $('token').value;
  if (!password) return;
  $('login-submit').disabled = true;
  $('login-error').textContent = '';
  let response, body;
  try {
    response = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    body = await response.json();
  } catch {
    response = null;
  }
  $('login-submit').disabled = false;
  if (!response?.ok) {
    $('login-error').textContent = response?.status === 401
      ? tr('Password belum cocok. Periksa lagi, lalu coba sekali lagi.')
      : response?.status === 429 ? tr`Terlalu banyak percobaan yang gagal. Coba lagi dalam ${Math.ceil(body.retry_s / 60)} menit.`
      : tr('Server belum menjawab. Coba lagi sebentar lagi.');
    $('token').select();
    return;
  }
  $('token').value = '';
  token = body.session;
  sessionStorage.setItem(TOKEN_KEY, token);
  enterHub();
}

function hubLogout() {
  fetch('/api/session', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
  $('hub-ask').close();
  logout();
}

$('hub-logout').onclick = hubLogout;

/** After logging in: opens the account of last time when it is connected, otherwise the list. */
async function enterHub() {
  try {
    me = await hubApi('/api/me');
  } catch (e) {
    if (e.status !== 401) setTimeout(enterHub, RELOAD_MS);
    return;
  }
  const stay = sessionStorage.getItem(STAY_KEY);
  sessionStorage.removeItem(STAY_KEY);
  hubPage = stay === 'users' && me.admin ? 'users' : 'accounts';
  showHub('');
  if (hubPage === 'users') loadUsers();
  if (!(await loadAccounts()) || stay) return;
  const connected = hubAccounts.filter((a) => a.state === 'connected');
  const last = connected.find((a) => a.id === localStorage.getItem(ACCOUNT_KEY));
  const pick = last ?? (hubAccounts.length === 1 ? connected[0] : undefined);
  if (pick) openAccount(pick.id);
  else $('accounts-title').focus();
}

function showHub(message) {
  setText($('hub-user'), tr`Masuk sebagai ${me.name}`);
  document.querySelector('#hub-bar nav').hidden = !me.admin;
  $('hub-message').textContent = message;
  for (const page of ['accounts', 'users']) {
    $(`${page}-page`).hidden = hubPage !== page;
    if (hubPage === page) $(`hub-${page}`).setAttribute('aria-current', 'page');
    else $(`hub-${page}`).removeAttribute('aria-current');
  }
  $('add-limit').textContent = tr`Kamu bisa punya sampai ${me.max_accounts} akun MT5.`;
  draw();
}

$('hub-accounts').onclick = () => {
  hubPage = 'accounts';
  showHub('');
  loadAccounts();
  $('accounts-title').focus();
};
$('hub-users').onclick = () => {
  hubPage = 'users';
  showHub('');
  loadUsers();
  $('users-title').focus();
};

function openAccount(id) {
  clearTimeout(pollTimer);
  pollJob++;
  hubAccount = id;
  localStorage.setItem(ACCOUNT_KEY, id);
  const a = hubAccounts.find((a) => a.id === id);
  $('account-open').hidden = false;
  $('account-open').textContent = tr`Akun ${a.login}`;
  $('account-open').setAttribute('aria-label', tr`Akun ${a.login}: ganti atau kelola akun MT5`);
  link = 'connecting';
  attempt = 0;
  connect();
  draw();
}

/** Back to the list of accounts. */
function leaveAccount(message = '') {
  hubAccount = null;
  leave();
  hubPage = 'accounts';
  showHub(message);
  loadAccounts();
  requestAnimationFrame(() => $(message ? 'hub-message' : 'accounts-title').focus());
}

$('account-open').onclick = () => leaveAccount();

function accountGone() {
  const a = hubAccounts.find((a) => a.id === hubAccount);
  return tr`Akun ${a?.login ?? ''} sudah berhenti. Masuk lagi ke akun ini untuk melanjutkan.`;
}

const ACCOUNT_ERRORS = {
  'invalid-account': tr('Nomor akun atau password MT5 salah. Periksa lagi, lalu masuk lagi.'),
  'server-not-found': tr('Broker tidak ditemukan. Periksa namanya persis seperti di MT5, atau isi alamat servernya dalam bentuk host:port.'),
  'no-connection': tr('MT5 belum bisa tersambung ke server broker. Coba masuk lagi sebentar lagi.'),
};

function stateText(a) {
  switch (a.state) {
    case 'connected': return [tr('Tersambung'), ''];
    case 'starting': return [tr('Sedang masuk'), tr('MT5 sedang masuk ke server broker. Untuk server yang baru pertama dipakai, ini bisa sampai 2 menit.')];
    case 'stopped': return [tr('Berhenti'), tr('Masukkan password MT5 untuk masuk lagi.')];
    default: return [tr('Gagal masuk'), ACCOUNT_ERRORS[a.error] ?? tr('MT5 berhenti karena galat. Coba masuk lagi. Kalau terulang, hubungi admin.')];
  }
}

/** What the hub refused, in words for this user. */
function hubRefusal(e) {
  if (e.status === undefined) return tr('Server belum menjawab. Periksa koneksi, lalu coba lagi.');
  switch (e.message) {
    case 'limit-user': return tr`Kamu sudah punya ${me.max_accounts} akun MT5, batas untuk setiap pengguna. Hapus akun yang tidak dipakai untuk menambah yang baru.`;
    case 'limit-total': return tr('Server sedang penuh: semua slot MT5 terpakai. Coba lagi nanti, atau minta admin menambah batasnya.');
    case 'exists': return tr('Akun ini sudah ada di daftarmu. Pakai tombol Masuk lagi di akun itu.');
    case 'running': return tr('Akun ini sudah berjalan.');
    case 'the password must have at least 8 characters': return tr('Password minimal 8 karakter.');
    case 'choose another password': return tr('Password ini sudah terpakai. Pilih password lain.');
  }
  if (e.status === 404) return tr('Data ini sudah tidak ada. Daftarnya sudah diperbarui.');
  if (e.status >= 500) return tr('Server gagal menjalankan permintaan ini. Coba lagi. Kalau terulang, hubungi admin.');
  return tr`Server menolak permintaan ini (${e.message}).`;
}

function hubButton(text, label, onclick) {
  const button = el('button', text);
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.onclick = onclick;
  return button;
}

/** A form in a row of a list that asks for one password. */
function passwordForm(id, labelText, submitText, onsubmit) {
  const form = el('form', '', 'row-form');
  form.hidden = true;
  const label = el('label', labelText);
  const input = el('input');
  Object.assign(input, { id, type: 'password', autocomplete: 'off', required: true });
  label.htmlFor = id;
  const error = el('p', '', 'error');
  error.setAttribute('role', 'alert');
  const go = el('button', submitText, 'primary');
  const cancel = el('button', tr('Batal'));
  cancel.type = 'button';
  cancel.onclick = () => {
    form.hidden = true;
    error.textContent = '';
    input.value = '';
  };
  const buttons = el('div', '', 'row-actions');
  buttons.append(go, cancel);
  form.append(label, input, error, buttons);
  form.onsubmit = (event) => {
    event.preventDefault();
    onsubmit(input.value, error, go);
  };
  return { form, input, error, open: () => { form.hidden = false; input.focus(); } };
}

const cards = new Map(); // account id -> its nodes in the list

function accountCard(a) {
  const name = tr`akun ${a.login}`;
  const li = el('li', '', 'card');
  li.dataset.id = a.id;
  const title = el('h3');
  title.append(el('span', String(a.login)), ' ', el('span', a.server, 'note'));
  const state = el('p', '', 'state');
  const detail = el('p', '', 'note');
  const actions = el('div', '', 'row-actions');
  const start = passwordForm(`start-${a.id}`, tr`Password MT5 untuk ${a.login}`, tr('Masuk'), (password, error, go) => startAccount(a.id, password, error, go));
  const open = hubButton(tr('Buka trading'), tr`Buka trading di ${name}`, () => openAccount(a.id));
  open.className = 'primary';
  const again = hubButton(tr('Masuk lagi'), tr`Masuk lagi ke ${name}`, start.open);
  const stop = hubButton(tr('Hentikan'), tr`Hentikan ${name}`, () => stopAccount(a.id, stop));
  const remove = hubButton(tr('Hapus'), tr`Hapus ${name}`, () => askDelete(a));
  actions.append(open, again, stop, remove);
  li.append(title, state, detail, actions, start.form);
  return { li, state, detail, open, again, stop, start };
}

function drawAccounts() {
  const ids = hubAccounts.map((a) => a.id);
  for (const id of cards.keys()) if (!ids.includes(id)) cards.delete(id);
  for (const a of hubAccounts) if (!cards.has(a.id)) cards.set(a.id, accountCard(a));
  const list = $('accounts-list');
  if (ids.some((id, i) => list.children[i] !== cards.get(id).li) || list.children.length !== ids.length) {
    list.replaceChildren(...ids.map((id) => cards.get(id).li));
  }
  for (const a of hubAccounts) {
    const c = cards.get(a.id);
    const [head, text] = stateText(a);
    setText(c.state, head);
    c.state.dataset.state = a.state;
    setText(c.detail, text);
    c.open.hidden = a.state !== 'connected';
    c.again.hidden = a.state === 'connected' || a.state === 'starting';
    c.stop.hidden = !c.again.hidden;
    if (c.again.hidden) c.start.form.hidden = true;
  }
  $('accounts-empty').hidden = hubAccounts.length > 0;
}

/** The broker names that connected before, for the suggestions of the Broker field. */
async function loadBrokers() {
  try {
    const names = await hubApi('/api/brokers');
    $('add-server-list').replaceChildren(...names.map((name) => Object.assign(document.createElement('option'), { value: name })));
  } catch {}
}

/** Reads the list; polls while an account is starting. False when it could not. */
async function loadAccounts() {
  clearTimeout(pollTimer);
  const job = ++pollJob;
  let list;
  try {
    list = await hubApi('/api/accounts');
  } catch (e) {
    if (job !== pollJob || e.status === 401) return false;
    $('accounts-error').textContent = tr`Daftar akun belum terbaca. ${hubRefusal(e)}`;
    pollTimer = setTimeout(loadAccounts, RELOAD_MS);
    return false;
  }
  if (job !== pollJob) return false;
  $('accounts-error').textContent = '';
  hubAccounts = list;
  drawAccounts();
  const online = list.filter((a) => a.state === 'connected').length;
  if (online !== knownOnline) {
    knownOnline = online;
    loadBrokers();
  }
  if (hubAccount === null && list.some((a) => a.state === 'starting')) pollTimer = setTimeout(loadAccounts, POLL_MS);
  return true;
}

$('account-add').onsubmit = async (event) => {
  event.preventDefault();
  const login = $('add-login').value.trim();
  const error = $('add-error');
  if (!/^[1-9][0-9]{0,18}$/.test(login)) {
    error.textContent = tr('Nomor akun hanya berisi angka, seperti yang tertulis di MT5.');
    $('add-login').focus();
    return;
  }
  error.textContent = '';
  $('add-submit').disabled = true;
  try {
    await hubApi('/api/accounts', { method: 'POST', body: JSON.stringify({ login: Number(login), password: $('add-password').value, server: $('add-server').value.trim() }) });
    $('account-add').reset();
    $('hub-message').textContent = tr`Akun ${login} ditambahkan. MT5 sedang masuk; tombol Buka trading muncul setelah tersambung.`;
  } catch (e) {
    if (e.status !== 401) error.textContent = hubRefusal(e);
  }
  $('add-submit').disabled = false;
  loadAccounts();
};

async function startAccount(id, password, error, go) {
  go.disabled = true;
  error.textContent = '';
  try {
    await hubApi(`/api/accounts/${id}/start`, { method: 'POST', body: JSON.stringify({ password }) });
    cards.get(id).start.input.value = '';
    cards.get(id).start.form.hidden = true;
  } catch (e) {
    if (e.status !== 401) error.textContent = hubRefusal(e);
  }
  go.disabled = false;
  loadAccounts();
}

async function stopAccount(id, button) {
  const a = hubAccounts.find((a) => a.id === id);
  button.disabled = true;
  button.textContent = tr('Menghentikan…');
  try {
    await hubApi(`/api/accounts/${id}/stop`, { method: 'POST', timeout: STOP_MS });
    $('hub-message').textContent = tr`Akun ${a.login} sudah berhenti. Posisi dan pending order tetap terbuka di broker.`;
  } catch (e) {
    if (e.status !== 401) $('hub-message').textContent = tr`Akun ${a.login} belum berhenti. ${hubRefusal(e)}`;
  }
  button.disabled = false;
  button.textContent = tr('Hentikan');
  loadAccounts();
}

function ask(title, text, go, action) {
  $('hub-ask-title').textContent = title;
  $('hub-ask-text').textContent = text;
  $('hub-ask-go').textContent = go;
  askAction = action;
  $('hub-ask-go').disabled = true;
  $('hub-ask').showModal();
  $('hub-ask-back').focus();
  setTimeout(() => { $('hub-ask-go').disabled = false; }, ARM_MS);
}

$('hub-ask-back').onclick = () => $('hub-ask').close();
$('hub-ask-go').onclick = () => {
  $('hub-ask').close();
  askAction();
};

function askDelete(a) {
  ask(tr`Hapus akun ${a.login}?`,
    tr('MT5 untuk akun ini berhenti, lalu salinannya di server terhapus, termasuk EA dan hasil backtest yang kamu unggah. Posisi dan pending order tetap terbuka di broker.'),
    tr('Hapus akun'), async () => {
      try {
        await hubApi(`/api/accounts/${a.id}`, { method: 'DELETE', timeout: STOP_MS });
        if (localStorage.getItem(ACCOUNT_KEY) === a.id) localStorage.removeItem(ACCOUNT_KEY);
        $('hub-message').textContent = tr`Akun ${a.login} sudah dihapus dari server. Posisinya tetap terbuka di broker.`;
      } catch (e) {
        if (e.status !== 401) $('hub-message').textContent = tr`Akun ${a.login} belum terhapus. ${hubRefusal(e)}`;
      }
      loadAccounts();
      $('hub-message').focus();
    });
}

// The admin's page

async function loadUsers() {
  let list;
  try {
    list = await hubApi('/api/admin/users');
  } catch (e) {
    if (e.status !== 401) $('users-error').textContent = tr`Daftar pengguna belum terbaca. ${hubRefusal(e)}`;
    return;
  }
  $('users-error').textContent = '';
  $('users-list').replaceChildren(...list.map(userRow));
  $('users-empty').hidden = list.length > 0;
}

function userRow(user) {
  const li = el('li', '', 'card');
  li.dataset.name = user.name;
  const title = el('h3');
  title.append(el('span', user.name), ' ', el('span', tr`${user.accounts} akun MT5`, 'note'));
  const form = passwordForm(`password-${user.name}`, tr`Password web baru untuk ${user.name}`, tr('Simpan password'), async (password, error, go) => {
    go.disabled = true;
    error.textContent = '';
    try {
      await hubApi(`/api/admin/users/${encodeURIComponent(user.name)}/password`, { method: 'PUT', body: JSON.stringify({ password }) });
      $('hub-message').textContent = tr`Password web ${user.name} sudah diganti. Sesi lama ${user.name} sudah keluar.`;
      loadUsers();
      $('hub-message').focus();
    } catch (e) {
      if (e.status !== 401) error.textContent = hubRefusal(e);
    }
    go.disabled = false;
  });
  form.input.autocomplete = 'new-password';
  const actions = el('div', '', 'row-actions');
  actions.append(
    hubButton(tr('Ganti password'), tr`Ganti password ${user.name}`, form.open),
    hubButton(tr('Hapus'), tr`Hapus pengguna ${user.name}`, () => askDeleteUser(user)),
  );
  li.append(title, actions, form.form);
  return li;
}

function askDeleteUser(user) {
  const theirs = user.accounts
    ? tr`${user.accounts} akun MT5 miliknya ikut berhenti, lalu salinannya di server terhapus, termasuk EA dan hasil backtest yang diunggah. Posisi dan pending order tetap terbuka di broker.`
    : tr('Pengguna ini belum punya akun MT5.');
  ask(tr`Hapus pengguna ${user.name}?`, tr`${user.name} tidak bisa masuk lagi. ${theirs}`, tr('Hapus pengguna'), async () => {
    try {
      await hubApi(`/api/admin/users/${encodeURIComponent(user.name)}`, { method: 'DELETE', timeout: STOP_MS });
      $('hub-message').textContent = tr`Pengguna ${user.name} sudah dihapus.`;
    } catch (e) {
      if (e.status !== 401) $('hub-message').textContent = tr`Pengguna ${user.name} belum terhapus. ${hubRefusal(e)}`;
    }
    loadUsers();
    $('hub-message').focus();
  });
}

$('user-add').onsubmit = async (event) => {
  event.preventDefault();
  const name = $('user-name').value.trim();
  const error = $('user-error');
  if (!USER_NAME.test(name) || name === 'admin') {
    error.textContent = tr('Nama ini belum bisa dipakai. Pakai 1 sampai 32 karakter: huruf kecil a–z, angka, _ atau -, selain admin.');
    $('user-name').focus();
    return;
  }
  error.textContent = '';
  $('user-submit').disabled = true;
  try {
    await hubApi('/api/admin/users', { method: 'POST', body: JSON.stringify({ name, password: $('user-password').value }) });
    $('user-add').reset();
    $('hub-message').textContent = tr`Pengguna ${name} sudah ditambahkan. Berikan password web-nya kepada ${name}.`;
    loadUsers();
  } catch (e) {
    if (e.status === 409) error.textContent = tr('Nama ini sudah dipakai. Pilih nama lain.');
    else if (e.status !== 401) error.textContent = hubRefusal(e);
  }
  $('user-submit').disabled = false;
};

// ---- Strategy Tester and live EAs: views over the panes, which keep running ----

const overState = () => ({
  signed: token !== null, linked: token !== null && link === 'up', live: isLive(), demo: status.hello?.demo, trading: status.trading,
  infos, watched: status.symbols, symbol: selected, tf, currency: status.hello?.currency ?? '',
});

/** The buttons of the panes came to another place under the pointer. */
function panesMoved() {
  quiet();
  rowsMoved();
}

const views = createViews(panesMoved);
const setup = createSetup({ api, timeframes: TIMEFRAME_GROUPS, state: overState, views });
const experts = createExperts({
  api, state: overState, views, setup, moved: panesMoved,
  showPositions: () => {
    views.show(null);
    if (oneColumn.matches) showTab('trade');
    else showView('positions');
    $('positions').scrollIntoView({ block: 'nearest' });
    $('view-positions').focus({ preventScroll: true });
  },
});
const tester = createTester({ api, money, price, volume, parseNumber, state: overState, views, setup, runLive: experts.prepare });
views.restore();

/** The connection, the symbols or the watchlist changed. */
function overChanged() {
  if (views.isOpen()) setup.fillForm();
  for (const part of [setup, tester, experts]) part.changed();
}

showPanel();
detect();
