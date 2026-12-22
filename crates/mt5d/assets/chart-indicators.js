// The indicators on the chart: which ones are active, their drawing, legends and dialogs.
//
// app.js owns the chart and the candles. The plots are painted by chart primitives and not by
// chart series: a shift into the future then needs no invented bar times, and an overlay takes
// no part in the price scale, so it cannot squeeze the candles.

import { tr } from './lang.js';
import { LineSeries, LineStyle } from './lightweight-charts.js';
import { GROUPS, INDICATORS, defaultParams, getIndicator, normalizeParams } from './indicators.js';

const STORAGE_KEY = 'mt5d-indicators'; // in localStorage: { v, items: [{ id, params, colors, widths, hidden }] }
const MAX_ACTIVE = 10;
const MAX_PANES = 4;
const PALETTE = {
  dark: ['#58aefc', '#ff9f43', '#4fc99a', '#ff6f91', '#b794f6', '#39c5cf', '#f2cc60', '#93a0ad'],
  light: ['#0a5fb4', '#b35900', '#08714c', '#b0123f', '#6f42c1', '#0b7285', '#856404', '#56626e'],
};
const PRICE_LIKE = ['macd', 'atr', 'ao', 'stddev']; // own panes in price units: one digit more than the price
const WHOLE = ['volume', 'obv'];
const VOLUME_BASED = ['volume', 'obv', 'mfi', 'vwap'];
const ROW_HEIGHT = 20; // of a legend
const SEPARATOR = 1; // height of the line between two panes

const $ = (id) => document.getElementById(id);

function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function iconButton(text, label, action) {
  const button = el('button', text);
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.onclick = action;
  return button;
}

const isColor = (value) => (Number.isInteger(value) && value >= 0 && value < 8) || /^#[0-9a-f]{6}$/i.test(value);
const isWidth = (value) => Number.isInteger(value) && value >= 1 && value <= 4;
const defaultWidth = ({ kind }) => (kind === 'dots' ? 2 : 1);

/** One entry of the storage in a usable form, or null. */
function readItem(saved) {
  const entry = getIndicator(saved?.id);
  if (!entry) return null;
  return {
    entry,
    params: normalizeParams(entry, saved.params),
    colors: entry.plots.map(({ color }, i) => (isColor(saved.colors?.[i]) ? saved.colors[i] : color)),
    widths: entry.plots.map((plot, i) => (isWidth(saved.widths?.[i]) ? saved.widths[i] : defaultWidth(plot))),
    hidden: saved.hidden === true,
  };
}

function readItems() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  } catch {
    saved = null;
  }
  const items = [];
  for (const item of Array.isArray(saved?.items) ? saved.items.map(readItem) : []) {
    if (item && !limitText(items, item.entry)) items.push(item);
  }
  return items;
}

const ownPane = ({ entry }) => entry.pane === 'own';

/** Why this indicator cannot be added now, or ''. */
function limitText(items, entry) {
  if (items.length >= MAX_ACTIVE) return tr`Grafik memuat paling banyak ${MAX_ACTIVE} indikator. Hapus satu untuk menambah yang lain.`;
  if (entry.pane === 'own' && items.filter(ownPane).length >= MAX_PANES) return tr`Panel bawah memuat paling banyak ${MAX_PANES} indikator. Hapus satu untuk menambah yang lain.`;
  return '';
}

/** "Moving Average 20 EMA": what tells two of the same kind apart. */
function title({ entry, params }) {
  const parts = [entry.name];
  for (const { key, type, options, default: usual } of entry.params) {
    const value = params[key];
    if (type !== 'choice') {
      if (value !== 0 || !/shift/i.test(key)) parts.push(value);
    } else if (key === 'method') parts.push(value.toUpperCase());
    else if (value !== usual) parts.push(tr(options.find((option) => option.value === value).label));
  }
  return parts.join(' ');
}

/**
 * `series` are the candles and `box` is the element around the chart. `changed` runs after the
 * list or the pane heights changed, `closed` after a dialog closed. `top` gives the height
 * that is taken above the legend of the candles.
 */
export function createIndicators({ chart, series, box, top: taken, changed, closed }) {
  let items = readItems(); // { entry, params, colors, widths, hidden, anchor, lines, result, row }
  let bars = []; // the rows of the candles, oldest first; app.js changes them in place
  let digits = 5;
  let palette = PALETTE.dark;
  let dirty = true; // the results are older than the bars
  let pending = false; // a frame is requested
  let pointed = null; // bar index under the crosshair
  let legendsOpen = null; // of the candles' pane; null: depends on the width
  let editing = null;
  let repaint = () => {};

  const color = (value) => (typeof value === 'number' ? palette[value] : value);

  // ---- Calculation ----

  /** At most once per change of the bars, when something needs the results. */
  function ensure() {
    if (!dirty) return;
    dirty = false;
    for (const item of items) if (!item.hidden) item.result = item.entry.calc(bars, item.params);
  }

  const valueAt = ({ result }, key, i) => result?.values[key][i - result.offsets[key]] ?? null;

  // ---- Painting ----

  /** The bars in view, with one more on each side, and the x of a bar. */
  function view() {
    const range = chart.timeScale().getVisibleLogicalRange();
    if (!range) return null;
    const x0 = chart.timeScale().logicalToCoordinate(0);
    const step = chart.timeScale().logicalToCoordinate(1) - x0;
    return { from: Math.floor(range.from) - 1, to: Math.ceil(range.to) + 1, step, x: (i) => x0 + i * step };
  }

  function points(item, key, { from, to, x }, scale) {
    const out = [];
    for (let i = from; i <= to; i++) {
      const value = valueAt(item, key, i);
      out.push(value === null ? null : { x: x(i), y: scale.priceToCoordinate(value) });
    }
    return out;
  }

  /** The area between two plots, in the colour of the upper one. */
  function paintFill(context, item, [first, second], area, scale) {
    const a = points(item, first, area, scale);
    const b = points(item, second, area, scale);
    const colorOf = (key) => color(item.colors[item.entry.plots.findIndex((plot) => plot.key === key)]);
    context.globalAlpha = 0.1;
    for (const [key, sign] of [[first, 1], [second, -1]]) {
      context.fillStyle = colorOf(key);
      context.beginPath();
      for (let i = 1; i < a.length; i++) {
        if (!a[i - 1] || !b[i - 1] || !a[i] || !b[i]) continue;
        const [before, after] = [(b[i - 1].y - a[i - 1].y) * sign, (b[i].y - a[i].y) * sign]; // above 0: `key` is the upper one
        if (before <= 0 && after <= 0) continue;
        const cross = before / (before - after);
        const at = { x: a[i - 1].x + (a[i].x - a[i - 1].x) * cross, y: a[i - 1].y + (a[i].y - a[i - 1].y) * cross };
        const [left, right] = [before > 0 ? [a[i - 1], b[i - 1]] : [at, at], after > 0 ? [a[i], b[i]] : [at, at]];
        context.moveTo(left[0].x, left[0].y);
        context.lineTo(right[0].x, right[0].y);
        context.lineTo(right[1].x, right[1].y);
        context.lineTo(left[1].x, left[1].y);
        context.closePath();
      }
      context.fill();
    }
    context.globalAlpha = 1;
  }

  function paintPlot(context, item, index, area, scale) {
    const { key, kind } = item.entry.plots[index];
    const list = points(item, key, area, scale);
    context.strokeStyle = context.fillStyle = color(item.colors[index]);
    const width = item.widths[index];
    context.beginPath();
    if (kind === 'histogram') {
      const zero = scale.priceToCoordinate(0);
      const bar = Math.max(1, area.step * (0.4 + 0.1 * width));
      for (const point of list) if (point) context.rect(point.x - bar / 2, Math.min(point.y, zero), bar, Math.max(1, Math.abs(point.y - zero)));
      context.fill();
    } else if (kind === 'dots') {
      const radius = 0.75 + width / 2;
      for (const point of list) {
        if (!point) continue;
        context.moveTo(point.x + radius, point.y);
        context.arc(point.x, point.y, radius, 0, 2 * Math.PI);
      }
      context.fill();
    } else {
      context.lineWidth = width;
      context.lineJoin = 'round';
      let open = false;
      for (const point of list) {
        if (point) context[open ? 'lineTo' : 'moveTo'](point.x, point.y);
        open = point !== null;
      }
      context.stroke();
    }
  }

  /** Paints what `list()` gives on the scale of `scale`. */
  function primitive(scale, list, attached) {
    const draw = (paint) => ({ draw: (target) => target.useMediaCoordinateSpace(({ context }) => {
      ensure();
      const area = view();
      if (!area || scale.priceToCoordinate(0) === null) return;
      for (const item of list()) if (!item.hidden && item.result) paint(context, item, area);
    }) });
    const below = draw((context, item, area) => item.entry.fills.forEach((fill) => paintFill(context, item, fill, area, scale)));
    const above = draw((context, item, area) => item.entry.plots.forEach((plot, i) => paintPlot(context, item, i, area, scale)));
    const views = [{ zOrder: () => 'bottom', renderer: () => below }, { zOrder: () => 'normal', renderer: () => above }];
    return { paneViews: () => views, attached: ({ requestUpdate }) => attached?.(requestUpdate) };
  }

  series.attachPrimitive(primitive(series, () => items.filter((item) => !ownPane(item)), (update) => { repaint = update; }));

  // ---- Own panes: an invisible series holds the scale and the pane ----

  /** Fits the pane to the values in view and the levels. */
  function fitPane(item) {
    ensure();
    const area = view();
    let [low, high] = [Infinity, -Infinity];
    const add = (value) => { low = Math.min(low, value); high = Math.max(high, value); };
    item.entry.levels.forEach(add);
    if (item.entry.plots.some(({ kind }) => kind === 'histogram')) add(0);
    if (area && item.result) {
      for (const { key } of item.entry.plots) {
        for (let i = area.from; i <= area.to; i++) {
          const value = valueAt(item, key, i);
          if (value !== null) add(value);
        }
      }
    }
    if (low > high) return null;
    if (low === high) [low, high] = [low - 1, high + 1];
    return { priceRange: { minValue: low, maxValue: high } };
  }

  const precision = ({ id, pane }) => (pane === 'price' ? digits : PRICE_LIKE.includes(id) ? digits + 1 : WHOLE.includes(id) ? 0 : 2);

  const format = (entry) => ({ type: 'price', precision: precision(entry), minMove: 10 ** -precision(entry) });

  function openPane(item) {
    item.anchor = chart.addSeries(LineSeries, {
      lineVisible: false, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false,
      priceFormat: format(item.entry), autoscaleInfoProvider: () => fitPane(item),
    }, chart.panes().length);
    item.anchor.priceScale().applyOptions({ scaleMargins: { top: 0.2, bottom: 0.08 } }); // Room for the legend.
    item.anchor.attachPrimitive(primitive(item.anchor, () => [item]));
    item.lines = item.entry.levels.map((price) => item.anchor.createPriceLine({ price, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: '' }));
    item.anchor.setData(bars.map(([time]) => ({ time, value: 0 })));
    paintLevels(item);
  }

  function paintLevels(item) {
    const [line, text] = [palette[7], palette === PALETTE.dark ? '#11161d' : '#ffffff'];
    for (const level of item.lines) level.applyOptions({ color: line, axisLabelColor: line, axisLabelTextColor: text });
  }

  /** The candles keep at least half of the height. */
  function sharePanes() {
    const own = items.filter(ownPane).length;
    const share = Math.min(0.22, 0.5 / Math.max(own, 1));
    chart.panes().forEach((pane, i) => pane.setStretchFactor(i === 0 ? 1 - share * own : share));
    box.style.setProperty('--own-panes', own);
  }

  // ---- Legends ----

  const legends = el('div');
  legends.id = 'legends';
  box.append(legends);
  const main = el('div', '', 'legend');
  const toggle = el('button');
  toggle.type = 'button';
  toggle.className = 'legend-toggle';
  toggle.onclick = () => {
    legendsOpen = !isOpen();
    draw();
    changed();
  };
  main.append(toggle);
  legends.append(main);

  // Closed at first where it would hide much of the candles.
  const isOpen = () => legendsOpen ?? (box.clientWidth >= 600
    && items.filter((item) => !ownPane(item)).length * ROW_HEIGHT <= chart.paneSize().height * 0.35);

  function legendRow(item) {
    const row = el('div', '', 'legend-row');
    const hide = iconButton('', '', () => {
      item.hidden = !item.hidden;
      dirty = true;
      save();
    });
    const name = el('b');
    const values = el('span');
    values.append(...item.entry.plots.map(() => el('i')));
    // The buttons come first: the width of the values changes all the time.
    row.append(hide, iconButton('⚙︎', '', () => openSettings(item)), iconButton('×', '', () => remove(item)), name, values);
    item.row = row;
    if (!ownPane(item)) main.append(row);
    else {
      item.legend = el('div', '', 'legend');
      item.legend.append(row);
      legends.append(item.legend);
    }
    nameRow(item);
  }

  function nameRow({ entry, params, hidden, colors, row }) {
    const text = title({ entry, params });
    const [hide, set, drop, name, values] = row.children;
    name.textContent = text;
    hide.textContent = hidden ? '○' : '●';
    for (const [button, label] of [[hide, hidden ? tr('Tampilkan') : tr('Sembunyikan')], [set, tr('Atur')], [drop, tr('Hapus')]]) {
      button.title = label;
      button.setAttribute('aria-label', `${label} ${text}`);
    }
    row.classList.toggle('off', hidden);
    [...values.children].forEach((node, i) => {
      node.style.color = color(colors[i]);
      node.title = tr(entry.plots[i].label);
    });
  }

  const number = (value, entry) => value.toFixed(precision(entry)).replace('-', '−');

  let obstacle = null; // where the legend of the candles is, for the trade labels

  function draw() {
    ensure();
    const overlays = items.filter((item) => !ownPane(item));
    const open = isOpen();
    main.hidden = !overlays.length;
    toggle.hidden = open && overlays.length < 2 && legendsOpen === null;
    toggle.textContent = tr`${open ? '▾' : '▸'} ${overlays.length} indikator`;
    toggle.setAttribute('aria-expanded', open);
    const at = pointed ?? bars.length - 1;
    for (const item of items) {
      item.row.hidden = !ownPane(item) && !open;
      if (item.row.hidden) continue;
      item.entry.plots.forEach(({ key }, i) => {
        const value = item.hidden ? null : valueAt(item, key, at);
        const node = item.row.lastChild.children[i];
        const text = value === null ? '' : number(value, item.entry);
        if (node.textContent !== text) node.textContent = text;
      });
    }
    placeLegends();
  }

  function placeLegends() {
    const heights = chart.panes().map((pane) => pane.getHeight());
    let top = 0;
    const tops = heights.map((height) => {
      const at = top;
      top += height + SEPARATOR;
      return at;
    });
    const axis = chart.priceScale('right').width();
    legends.style.right = `${axis}px`;
    for (const { anchor, legend } of items) {
      if (!anchor) continue;
      const i = anchor.getPane().paneIndex();
      legend.style.top = `${tops[i] + 2}px`;
      legend.hidden = heights[i] < 20;
    }
    main.style.top = `${taken() + 2}px`;
    main.style.maxHeight = `${Math.max(24, heights[0] - taken() - 8)}px`;
    const { offsetLeft: x, offsetTop: y, offsetWidth, offsetHeight: height } = main;
    // Rounded up, so a new digit does not nudge the labels beside it.
    obstacle = main.hidden ? null : { x, y, width: Math.ceil(offsetWidth / 40) * 40, height };
  }

  // ---- Updates ----

  /** The legends, once per frame. */
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      draw();
    });
  }

  /** Asks the chart for a new picture. It paints once per frame, however often this is called. */
  function refresh() {
    const time = bars.at(-1)?.[0];
    // A new value makes the chart fit the pane again.
    if (time !== undefined) for (const { anchor } of items) anchor?.update({ time, value: 0 });
    repaint();
    schedule();
  }

  chart.subscribeCrosshairMove(({ logical, point }) => {
    const next = point && logical !== undefined && logical !== null ? Math.round(logical) : null;
    if (next === pointed) return;
    pointed = next;
    if (items.length) schedule();
  });

  // The separators have no event of their own.
  let heightsText = '';
  function watchHeights() {
    const text = chart.panes().map((pane) => pane.getHeight()).join();
    if (text === heightsText) return;
    heightsText = text;
    placeLegends();
    changed();
  }
  series.attachPrimitive({ paneViews: () => [], updateAllViews: () => { requestAnimationFrame(watchHeights); } });

  function save() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      v: 1, items: items.map(({ entry, params, colors, widths, hidden }) => ({ id: entry.id, params, colors, widths, hidden })),
    }));
    for (const item of items) nameRow(item);
    refresh();
    changed();
  }

  function add(entry) {
    if (limitText(items, entry)) return;
    const used = items.filter((item) => item.entry === entry || (!ownPane(item) && entry.pane === 'price')).map(({ colors }) => colors[0]);
    let turn = 0; // Another one of the same kind, or on the same candles, takes other colours.
    while (turn < 7 && used.includes((entry.plots[0].color + turn) % 8)) turn++;
    const item = readItem({ id: entry.id, params: defaultParams(entry), colors: entry.plots.map((plot) => (plot.color + turn) % 8) });
    items.push(item);
    legendRow(item);
    if (ownPane(item)) {
      openPane(item);
      sharePanes();
    }
    dirty = true;
    save();
  }

  function remove(item) {
    items = items.filter((other) => other !== item);
    (item.legend ?? item.row).remove();
    if (item.anchor) {
      chart.removeSeries(item.anchor); // Takes its pane along.
      sharePanes();
    }
    save();
  }

  // ---- List of indicators ----

  function drawPicker() {
    const query = $('ind-search').value.trim().toLowerCase();
    const groups = GROUPS.map((group) => [group, INDICATORS.filter((entry) => entry.group === group && `${entry.name} ${entry.id}`.toLowerCase().includes(query))]);
    const focused = document.activeElement?.dataset?.indicator;
    $('ind-list').replaceChildren(...groups.filter(([, list]) => list.length).flatMap(([group, list]) => [el('h3', tr(group)), ...list.map((entry) => {
      const button = el('button');
      const count = items.filter((item) => item.entry === entry).length;
      button.type = 'button';
      button.dataset.indicator = entry.id;
      button.setAttribute('aria-disabled', limitText(items, entry) !== '');
      button.append(el('b', entry.name), el('span', entry.pane === 'own' ? tr('Panel bawah') : tr('Di grafik')), el('i', count ? tr`Tambah lagi (${count})` : tr('Tambah')));
      button.onclick = () => {
        const problem = limitText(items, entry);
        add(entry);
        drawPicker();
        $('ind-note').textContent = problem || tr`${entry.name} terpasang. ${items.length} dari ${MAX_ACTIVE} indikator aktif.`;
        $('ind-note').classList.toggle('error', problem !== '');
      };
      return button;
    })]));
    if (focused) $('ind-list').querySelector(`[data-indicator="${focused}"]`)?.focus();
    if (!$('ind-list').children.length) $('ind-list').append(el('p', tr('Indikator ini belum ada. Coba nama lain.'), 'note'));
  }

  $('ind-open').onclick = () => {
    $('ind-search').value = '';
    $('ind-note').textContent = tr`${items.length} dari ${MAX_ACTIVE} indikator aktif.`;
    $('ind-note').classList.remove('error');
    drawPicker();
    $('ind-picker').showModal();
    $('ind-list').scrollTop = 0;
    $('ind-search').focus();
  };
  $('ind-search').oninput = drawPicker;
  $('ind-close').onclick = () => $('ind-picker').close();

  // ---- Settings of one indicator ----

  function apply() {
    dirty = true;
    save();
  }

  function paramField(item, { key, label, type, options, min, max }) {
    const field = el('div', '', 'field');
    const input = el(type === 'choice' ? 'select' : 'input');
    const name = el('label', tr(label));
    const error = el('p', '', 'error');
    input.id = name.htmlFor = `ind-param-${key}`;
    error.id = `${input.id}-error`;
    error.setAttribute('role', 'alert');
    if (type === 'choice') {
      input.append(...options.map((option) => new Option(tr(option.label), option.value)));
      input.value = item.params[key];
      input.onchange = () => {
        item.params[key] = input.value;
        apply();
      };
    } else {
      input.inputMode = type === 'int' ? 'numeric' : 'decimal';
      input.autocomplete = 'off';
      input.maxLength = 12;
      input.value = item.params[key];
      input.setAttribute('aria-describedby', error.id);
      input.oninput = () => {
        const text = input.value.trim().replace(',', '.');
        const value = /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
        const usable = value >= min && value <= max && (type === 'float' || Number.isInteger(value));
        error.textContent = usable ? '' : tr`Isi angka${type === 'int' ? tr(' bulat') : ''} antara ${min} dan ${max}.`;
        input.setAttribute('aria-invalid', !usable);
        if (!usable) return;
        item.params[key] = value;
        apply();
      };
    }
    field.append(name, input, error);
    return field;
  }

  function plotField(item, plot, i) {
    const row = el('div', '', 'ind-plot');
    const pick = el('input');
    pick.type = 'color';
    pick.value = color(item.colors[i]);
    pick.setAttribute('aria-label', tr`Warna ${tr(plot.label)}`);
    pick.oninput = () => {
      item.colors[i] = pick.value;
      apply();
    };
    const width = el('select');
    width.append(...[1, 2, 3, 4].map((value) => new Option(`${value}`, value)));
    width.value = item.widths[i];
    width.setAttribute('aria-label', tr`Tebal ${tr(plot.label)}`);
    width.onchange = () => {
      item.widths[i] = Number(width.value);
      apply();
    };
    row.append(el('span', tr(plot.label)), pick, width);
    return row;
  }

  function drawSettings() {
    $('ind-title').textContent = editing.entry.name;
    $('ind-params').replaceChildren(...editing.entry.params.map((param) => paramField(editing, param)));
    $('ind-plots').replaceChildren(...editing.entry.plots.map((plot, i) => plotField(editing, plot, i)));
  }

  function openSettings(item) {
    editing = item;
    drawSettings();
    $('ind-settings').showModal();
    ($('ind-params').querySelector('input, select') ?? $('ind-done')).focus();
  }

  $('ind-reset').onclick = () => {
    const { params, colors, widths } = readItem({ id: editing.entry.id });
    Object.assign(editing, { params, colors, widths });
    drawSettings();
    apply();
  };
  $('ind-done').onclick = () => $('ind-settings').close();
  for (const id of ['ind-picker', 'ind-settings']) $(id).addEventListener('close', closed);

  for (const item of items) {
    legendRow(item);
    if (ownPane(item)) openPane(item);
  }
  if (items.some(ownPane)) sharePanes();

  return {
    /** New candles; the same array is changed in place by later ticks. */
    setBars(rows) {
      bars = rows;
      dirty = true;
      const data = bars.map(([time]) => ({ time, value: 0 }));
      for (const { anchor } of items) anchor?.setData(data);
      schedule();
    },
    /** The last candle changed, or a new one was added. */
    tick() {
      if (!items.length) return;
      dirty = true;
      refresh();
    },
    setDigits(value) {
      digits = value;
      for (const { anchor, entry } of items) anchor?.applyOptions({ priceFormat: format(entry) });
      refresh();
    },
    setTheme(light) {
      palette = PALETTE[light ? 'light' : 'dark'];
      for (const item of items) {
        nameRow(item);
        if (item.lines) paintLevels(item);
      }
      refresh();
    },
    closeDialogs() {
      $('ind-picker').close();
      $('ind-settings').close();
    },
    any: () => items.length > 0,
    usesVolume: () => items.some(({ entry, hidden }) => !hidden && VOLUME_BASED.includes(entry.id)),
    obstacle: () => obstacle,
    /** The width of the chart or the height above the legend changed. */
    layout: schedule,
  };
}
