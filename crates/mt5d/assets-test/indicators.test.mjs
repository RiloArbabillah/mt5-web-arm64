import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INDICATORS, GROUPS, compute, defaultParams, getIndicator, normalizeParams } from '../assets/indicators.js';

// ---- Helpers ----

/** Deterministic random numbers, so a failure can be repeated. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Random walk candles, one per minute from a fixed server time. */
function randomBars(n, seed = 1, start = 1_700_000_000) {
  const next = rng(seed);
  const bars = [];
  let close = 1.1;
  for (let i = 0; i < n; i++) {
    const open = close;
    close = open + (next() - 0.5) * 0.004;
    const high = Math.max(open, close) + next() * 0.002;
    const low = Math.min(open, close) - next() * 0.002;
    bars.push([start + i * 60, open, high, low, close, Math.floor(next() * 500)]);
  }
  return bars;
}

/** Rows from close-only lists: open = previous close, high/low = the bigger/smaller of both. */
function fromCloses(closes, volumes = closes.map(() => 100)) {
  return closes.map((c, i) => {
    const o = i > 0 ? closes[i - 1] : c;
    return [1_700_000_000 + i * 60, o, Math.max(o, c), Math.min(o, c), c, volumes[i]];
  });
}

/** Rows from explicit [open, high, low, close, volume] tuples. */
function fromOhlcv(rows, start = 1_700_000_000) {
  return rows.map((r, i) => [start + i * 60, ...r]);
}

const flatBars = (n, price = 1.25, volume = 10) => fromOhlcv(Array.from({ length: n }, () => [price, price, price, price, volume]));

function closeTo(actual, expected, label, tol = 1e-9) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i++) {
    if (expected[i] === null || actual[i] === null) {
      assert.equal(actual[i], expected[i], `${label}[${i}]`);
    } else {
      assert.ok(Math.abs(actual[i] - expected[i]) <= tol * Math.max(1, Math.abs(expected[i])), `${label}[${i}]: ${actual[i]} vs ${expected[i]}`);
    }
  }
}

const col = (bars, i) => bars.map((r) => r[i]);
const [O, H, L, C, V] = [1, 2, 3, 4, 5];
const nulls = (n) => Array(n).fill(null);
const run = (id, bars, params) => compute(id, bars, params).values;

// ---- Independent slow references (straight from the formulas) ----

function refSma(x, p) {
  return x.map((_, i) => (i < p - 1 ? null : x.slice(i - p + 1, i + 1).reduce((a, b) => a + b, 0) / p));
}

function refMa(x, p, method) {
  if (method === 'sma') return refSma(x, p);
  if (method === 'lwma') {
    return x.map((_, i) => {
      if (i < p - 1) return null;
      let num = 0;
      for (let w = 1; w <= p; w++) num += x[i - p + w] * w;
      return num / ((p * (p + 1)) / 2);
    });
  }
  const out = Array(x.length).fill(null);
  if (method === 'ema') {
    const k = 2 / (p + 1);
    let e = x[0];
    for (let i = 1; i < x.length; i++) {
      e = k * x[i] + (1 - k) * e;
      if (i >= p - 1) out[i] = e;
    }
    if (p === 1) out[0] = x[0];
    return out;
  }
  let m = x.slice(0, p).reduce((a, b) => a + b, 0) / p; // smma
  if (x.length >= p) out[p - 1] = m;
  for (let i = p; i < x.length; i++) {
    m = (m * (p - 1) + x[i]) / p;
    out[i] = m;
  }
  return out;
}

const refPrice = (bars, kind) =>
  bars.map((r) => {
    const [, o, h, l, c] = r;
    return { open: o, high: h, low: l, close: c, median: (h + l) / 2, typical: (h + l + c) / 3, weighted: (h + l + 2 * c) / 4 }[kind];
  });

const refMax = (x, i, p) => Math.max(...x.slice(i - p + 1, i + 1));
const refMin = (x, i, p) => Math.min(...x.slice(i - p + 1, i + 1));

// ---- Catalogue ----

test('catalogue: shape of every entry', () => {
  const ids = new Set();
  for (const e of INDICATORS) {
    assert.ok(!ids.has(e.id), `duplicate id ${e.id}`);
    ids.add(e.id);
    assert.ok(e.name && typeof e.name === 'string');
    assert.ok(GROUPS.includes(e.group), `${e.id} group`);
    assert.ok(['price', 'own'].includes(e.pane), `${e.id} pane`);
    assert.ok(Array.isArray(e.levels) && e.levels.every(Number.isFinite));
    assert.ok(e.plots.length > 0);
    const keys = new Set();
    for (const p of e.plots) {
      assert.ok(p.key && p.label && !keys.has(p.key), `${e.id} plot ${p.key}`);
      keys.add(p.key);
      assert.ok(['line', 'histogram', 'dots', 'band'].includes(p.kind), `${e.id} kind ${p.kind}`);
      assert.ok(Number.isInteger(p.color) && p.color >= 0 && p.color <= 7);
    }
    for (const [a, b] of e.fills) assert.ok(keys.has(a) && keys.has(b));
    assert.equal(typeof e.calc, 'function');
  }
});

test('catalogue: the requested indicators are all there, in groups', () => {
  const want = ['ma', 'bb', 'envelopes', 'sar', 'ichimoku', 'alligator', 'fractals', 'supertrend', 'vwap', 'donchian', 'rsi', 'macd',
    'stochastic', 'atr', 'adx', 'cci', 'momentum', 'wpr', 'ao', 'stddev', 'obv', 'mfi', 'volume'];
  assert.deepEqual(INDICATORS.map((e) => e.id), want);
  for (const g of GROUPS) assert.ok(INDICATORS.some((e) => e.group === g), g);
  assert.equal(getIndicator('rsi').pane, 'own');
  assert.equal(getIndicator('ma').pane, 'price');
  assert.equal(getIndicator('nope'), null);
  assert.throws(() => compute('nope', [], {}));
});

test('catalogue: defaults are valid for each entry', () => {
  for (const e of INDICATORS) {
    const keys = new Set();
    for (const p of e.params) {
      assert.ok(p.key && p.label && !keys.has(p.key));
      keys.add(p.key);
      assert.ok(['int', 'float', 'choice'].includes(p.type));
      if (p.type === 'choice') {
        assert.ok(p.options.length > 1 && p.options.every((o) => o.value && o.label));
        assert.ok(p.options.some((o) => o.value === p.default), `${e.id}.${p.key} default is an option`);
      } else {
        assert.ok(Number.isFinite(p.min) && Number.isFinite(p.max) && p.min < p.max);
        assert.ok(p.default >= p.min && p.default <= p.max, `${e.id}.${p.key} default in range`);
        if (p.type === 'int') assert.ok(Number.isInteger(p.default));
      }
    }
    const defaults = defaultParams(e);
    assert.deepEqual(normalizeParams(e, defaults), defaults, `${e.id} defaults survive normalising`);
    assert.deepEqual(normalizeParams(e, undefined), defaults);
  }
});

test('normalizeParams: clamps, rounds and replaces bad values', () => {
  const rsi = getIndicator('rsi');
  assert.equal(normalizeParams(rsi, { period: 0 }).period, 1);
  assert.equal(normalizeParams(rsi, { period: 99999 }).period, 1000);
  assert.equal(normalizeParams(rsi, { period: 7.6 }).period, 8);
  assert.equal(normalizeParams(rsi, { period: 'x' }).period, 14);
  assert.equal(normalizeParams(rsi, { period: NaN }).period, 14);
  assert.equal(normalizeParams(rsi, { price: 'nonsense' }).price, 'close');
});

test('every entry: right length, null or finite, offsets for every plot, with defaults', () => {
  const bars = randomBars(400, 7);
  for (const e of INDICATORS) {
    const r = e.calc(bars, defaultParams(e));
    for (const p of e.plots) {
      const v = r.values[p.key];
      assert.equal(v.length, bars.length, `${e.id}.${p.key} length`);
      assert.ok(v.every((x) => x === null || (typeof x === 'number' && Number.isFinite(x))), `${e.id}.${p.key} finite`);
      assert.ok(Number.isInteger(r.offsets[p.key]), `${e.id}.${p.key} offset`);
      if (e.id !== 'macd' || p.key !== 'macd') assert.ok(v.some((x) => x !== null), `${e.id}.${p.key} has values on 400 bars`); // MT5 MACD has no separate line
    }
  }
});

test('every entry: tiny, empty, flat, zero-volume and huge-period input never gives NaN or Infinity', () => {
  const zeroVolume = randomBars(100, 3).map((r) => [r[0], r[1], r[2], r[3], r[4], 0]);
  const cases = {
    empty: [],
    one: randomBars(1),
    two: randomBars(2),
    three: randomBars(3),
    ten: randomBars(10, 4),
    flat: flatBars(200),
    flatZeroVolume: flatBars(200, 1.25, 0),
    zeroVolume,
  };
  for (const e of INDICATORS) {
    const huge = Object.fromEntries(e.params.filter((p) => p.type === 'int' && /period|slow|fast|signal|tenkan|kijun|senkou|kPeriod|dPeriod|slowing/i.test(p.key)).map((p) => [p.key, p.max]));
    for (const [name, bars] of Object.entries(cases)) {
      for (const params of [defaultParams(e), huge]) {
        const r = e.calc(bars, params);
        for (const p of e.plots) {
          const v = r.values[p.key];
          assert.equal(v.length, bars.length, `${e.id}/${name}.${p.key} length`);
          assert.ok(v.every((x) => x === null || (typeof x === 'number' && Number.isFinite(x))), `${e.id}/${name}.${p.key} finite`);
        }
      }
    }
  }
});

test('short input: fewer bars than the period gives all null', () => {
  const bars = randomBars(5);
  for (const id of ['ma', 'bb', 'envelopes', 'donchian', 'rsi', 'cci', 'momentum', 'wpr', 'stddev', 'mfi', 'atr', 'adx', 'stochastic', 'ichimoku', 'macd', 'supertrend']) {
    const r = run(id, bars, {});
    for (const [key, v] of Object.entries(r)) {
      if (id === 'ichimoku' && key === 'chikou') continue; // plots the close itself
      assert.deepEqual(v, nulls(5), `${id}.${key}`);
    }
  }
  assert.deepEqual(run('sar', randomBars(2), {}).sar, nulls(2));
  assert.deepEqual(run('fractals', randomBars(4), {}).up, nulls(4));
});

test('input rows are not modified', () => {
  const bars = randomBars(120, 9);
  const copy = JSON.parse(JSON.stringify(bars));
  for (const e of INDICATORS) e.calc(bars, defaultParams(e));
  assert.deepEqual(bars, copy);
});

// ---- Moving Average ----

test('ma: SMA by hand and shifted offset', () => {
  const bars = fromCloses([1, 2, 3, 4, 5]);
  const r = compute('ma', bars, { period: 3, method: 'sma', shift: 2 });
  assert.deepEqual(r.values.ma, [null, null, 2, 3, 4]);
  assert.equal(r.offsets.ma, 2);
});

test('ma: EMA seeds with the first price and shows from period-1', () => {
  const r = run('ma', fromCloses([1, 2, 3, 4, 5]), { period: 3, method: 'ema' });
  closeTo(r.ma, [null, null, 2.25, 3.125, 4.0625], 'ema');
});

test('ma: SMMA seeds with an SMA', () => {
  const r = run('ma', fromCloses([3, 6, 9, 12]), { period: 3, method: 'smma' });
  closeTo(r.ma, [null, null, 6, 8], 'smma');
});

test('ma: LWMA weights the newest bar most', () => {
  const r = run('ma', fromCloses([1, 2, 3, 4]), { period: 3, method: 'lwma' });
  closeTo(r.ma, [null, null, 14 / 6, 20 / 6], 'lwma');
});

test('ma: all methods and applied prices agree with the slow reference', () => {
  const bars = randomBars(300, 11);
  for (const method of ['sma', 'ema', 'smma', 'lwma']) {
    for (const price of ['close', 'open', 'high', 'low', 'median', 'typical', 'weighted']) {
      for (const period of [1, 2, 13, 50]) {
        closeTo(run('ma', bars, { period, method, price }).ma, refMa(refPrice(bars, price), period, method), `${method}/${price}/${period}`);
      }
    }
  }
});

test('applied prices by hand', () => {
  const bars = fromOhlcv([[10, 14, 8, 12, 1]]);
  const at = (price) => run('ma', bars, { period: 1, method: 'sma', price }).ma[0];
  assert.equal(at('open'), 10);
  assert.equal(at('high'), 14);
  assert.equal(at('low'), 8);
  assert.equal(at('close'), 12);
  assert.equal(at('median'), 11);
  assert.equal(at('typical'), 34 / 3);
  assert.equal(at('weighted'), 11.5);
});

// ---- Bands and channels ----

test('bb: population deviation by hand, shift on every plot', () => {
  const r = compute('bb', fromCloses([1, 2, 3, 4]), { period: 3, deviation: 2 });
  const sd = Math.sqrt(2 / 3);
  closeTo(r.values.basis, [null, null, 2, 3], 'basis');
  closeTo(r.values.upper, [null, null, 2 + 2 * sd, 3 + 2 * sd], 'upper');
  closeTo(r.values.lower, [null, null, 2 - 2 * sd, 3 - 2 * sd], 'lower');
  assert.deepEqual(r.offsets, { upper: 0, basis: 0, lower: 0 });
  assert.equal(compute('bb', fromCloses([1, 2, 3]), { shift: 4 }).offsets.upper, 4);
});

test('bb: slow reference on random data', () => {
  const bars = randomBars(200, 5);
  const price = col(bars, C);
  const r = run('bb', bars, { period: 20, deviation: 2.5 });
  const basis = refSma(price, 20);
  const upper = basis.map((m, i) => {
    if (m === null) return null;
    const s = Math.sqrt(price.slice(i - 19, i + 1).reduce((a, x) => a + (x - m) ** 2, 0) / 20);
    return m + 2.5 * s;
  });
  closeTo(r.basis, basis, 'basis');
  closeTo(r.upper, upper, 'upper');
});

test('bb: flat prices give zero width', () => {
  const r = run('bb', flatBars(50), {});
  assert.ok(Math.abs(r.upper[30] - r.lower[30]) < 1e-12);
});

test('envelopes: percent around the MA', () => {
  const r = run('envelopes', fromCloses([10, 20, 30]), { period: 2, deviation: 10, method: 'sma' });
  closeTo(r.upper, [null, 16.5, 27.5], 'upper');
  closeTo(r.lower, [null, 13.5, 22.5], 'lower');
});

test('donchian: highest high, lowest low, midpoint', () => {
  const bars = fromOhlcv([[1, 5, 1, 2, 1], [2, 6, 2, 3, 1], [3, 4, 0, 1, 1], [1, 3, 1, 2, 1]]);
  const r = run('donchian', bars, { period: 3 });
  assert.deepEqual(r.upper, [null, null, 6, 6]);
  assert.deepEqual(r.lower, [null, null, 0, 0]);
  assert.deepEqual(r.basis, [null, null, 3, 3]);
});

test('ichimoku: lines by hand, plain offsets for the shifted plots', () => {
  const bars = fromOhlcv([[0, 10, 6, 0, 1], [0, 12, 8, 0, 1], [0, 11, 5, 0, 1], [0, 14, 9, 0, 1], [0, 13, 7, 0, 1]]);
  const r = compute('ichimoku', bars.map((b) => [b[0], b[1], b[2], b[3], b[1] + 1, b[5]]), { tenkan: 2, kijun: 3, senkou: 4 });
  // highs 10 12 11 14 13, lows 6 8 5 9 7
  closeTo(r.values.tenkan, [null, (12 + 6) / 2, (12 + 5) / 2, (14 + 5) / 2, (14 + 7) / 2], 'tenkan');
  closeTo(r.values.kijun, [null, null, (12 + 5) / 2, (14 + 5) / 2, (14 + 5) / 2], 'kijun');
  closeTo(r.values.spanB, [null, null, null, (14 + 5) / 2, (14 + 5) / 2], 'spanB');
  closeTo(r.values.spanA, [null, null, (8.5 + 8.5) / 2, 9.5, (10.5 + 9.5) / 2], 'spanA');
  assert.equal(r.offsets.spanA, 3);
  assert.equal(r.offsets.spanB, 3);
  assert.equal(r.offsets.chikou, -3);
  assert.equal(r.offsets.tenkan, 0);
  assert.deepEqual(r.values.chikou, bars.map((b) => b[1] + 1));
});

test('alligator: per-line period, shift and median-price SMMA', () => {
  const bars = randomBars(100, 2);
  const r = compute('alligator', bars, {});
  const median = refPrice(bars, 'median');
  closeTo(r.values.jaws, refMa(median, 13, 'smma'), 'jaws');
  closeTo(r.values.teeth, refMa(median, 8, 'smma'), 'teeth');
  closeTo(r.values.lips, refMa(median, 5, 'smma'), 'lips');
  assert.deepEqual(r.offsets, { jaws: 8, teeth: 5, lips: 3 });
});

// ---- Parabolic SAR, Fractals, Supertrend, VWAP ----

test('sar: hand-computed run on rising bars', () => {
  const bars = fromOhlcv([[0, 10, 9, 0, 1], [0, 11, 10, 0, 1], [0, 12, 11, 0, 1], [0, 13, 12, 0, 1], [0, 14, 13, 0, 1]]);
  const r = run('sar', bars, { step: 0.02, maximum: 0.2 });
  closeTo(r.sar, [10, 11, 9, 9.06, 9.06 + 0.04 * (13 - 9.06)], 'sar');
});

test('sar: stays on the right side of the price and caps the acceleration', () => {
  const bars = randomBars(500, 21);
  const { sar } = run('sar', bars, {});
  assert.ok(sar.every((v) => v !== null));
  let flips = 0;
  for (let i = 1; i < bars.length; i++) {
    const below = sar[i] < bars[i][L] + 1e-12;
    const above = sar[i] > bars[i][H] - 1e-12;
    assert.ok(below || above, `bar ${i}: SAR inside the candle`);
    if (i > 1 && below !== (sar[i - 1] < bars[i - 1][L] + 1e-12)) flips++;
  }
  assert.ok(flips > 3, 'random data flips trend');
  // Constant uptrend: the step grows to the cap, so SAR approaches the price by at most 0.2 of the gap each bar.
  const up = fromOhlcv(Array.from({ length: 80 }, (_, i) => [i, i + 1, i, i + 1, 1]));
  const s = run('sar', up, { step: 0.02, maximum: 0.2 }).sar;
  assert.ok(s[79] < up[79][L]);
  assert.ok(s[79] - s[78] > 0);
});

test('fractals: five-bar rule, equal on the left only', () => {
  const highs = [1, 2, 5, 3, 2, 2, 2];
  const lows = [5, 4, 0, 4, 5, 5, 5];
  const bars = fromOhlcv(highs.map((h, i) => [3, h, lows[i], 3, 1]));
  const r = run('fractals', bars, {});
  assert.deepEqual(r.up, [null, null, 5, null, null, null, null]);
  assert.deepEqual(r.down, [null, null, 0, null, null, null, null]);
  // equal high on the right is not a fractal, equal on the left is
  const eqRight = fromOhlcv([[3, 1, 0, 3, 1], [3, 2, 0, 3, 1], [3, 5, 0, 3, 1], [3, 5, 0, 3, 1], [3, 2, 0, 3, 1], [3, 1, 0, 3, 1]]);
  assert.equal(run('fractals', eqRight, {}).up[2], null);
  assert.equal(run('fractals', eqRight, {}).up[3], 5);
});

test('fractals: nothing on flat prices', () => {
  const r = run('fractals', flatBars(30), {});
  assert.ok(r.up.every((v) => v === null) && r.down.every((v) => v === null));
});

function refSupertrend(bars, period, factor) {
  const n = bars.length;
  const h = col(bars, H);
  const l = col(bars, L);
  const c = col(bars, C);
  const tr = bars.map((_, i) => (i === 0 ? h[0] - l[0] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]))));
  const atr = Array(n).fill(null);
  atr[period - 1] = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < n; i++) atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
  const up = Array(n).fill(null);
  const down = Array(n).fill(null);
  let pu = 0;
  let pl = 0;
  let dir = 1;
  let line = null;
  for (let i = period - 1; i < n; i++) {
    const m = (h[i] + l[i]) / 2;
    let u = m + factor * atr[i];
    let lo = m - factor * atr[i];
    if (i > period - 1) {
      lo = lo > pl || c[i - 1] < pl ? lo : pl;
      u = u < pu || c[i - 1] > pu ? u : pu;
      if (line === pu) dir = c[i] > u ? -1 : 1;
      else dir = c[i] < lo ? 1 : -1;
    }
    line = dir === -1 ? lo : u;
    (dir === -1 ? up : down)[i] = line;
    pu = u;
    pl = lo;
  }
  return { up, down };
}

test('supertrend: matches the TradingView recurrence, one side at a time', () => {
  const bars = randomBars(400, 31);
  for (const [period, factor] of [[10, 3], [5, 1.5], [1, 2]]) {
    const r = run('supertrend', bars, { period, factor });
    const ref = refSupertrend(bars, period, factor);
    closeTo(r.up, ref.up, `up ${period}`);
    closeTo(r.down, ref.down, `down ${period}`);
    for (let i = 0; i < bars.length; i++) assert.ok(r.up[i] === null || r.down[i] === null);
    assert.ok(r.up.some((v) => v !== null) && r.down.some((v) => v !== null));
  }
});

test('supertrend: first value at period-1, on the upper band (down trend)', () => {
  const r = run('supertrend', randomBars(30, 2), { period: 10, factor: 3 });
  assert.equal(r.down[8], null);
  assert.ok(r.down[9] !== null);
});

test('vwap: resets each server day and uses tick volume', () => {
  const day = 86400;
  const rows = [
    [day * 10 + 100, 0, 12, 6, 9, 10], // typical 9
    [day * 10 + 200, 0, 13, 7, 10, 30], // typical 10
    [day * 11 + 100, 0, 3, 1, 2, 5], // new day, typical 2
    [day * 11 + 200, 0, 3, 1, 2, 0],
  ];
  const { vwap } = run('vwap', rows, {});
  closeTo(vwap, [9, (9 * 10 + 10 * 30) / 40, 2, 2], 'vwap');
});

test('vwap: no volume yet means null', () => {
  const rows = [[0, 1, 1, 1, 1, 0], [60, 1, 2, 1, 2, 0], [120, 1, 3, 1, 3, 4]];
  assert.deepEqual(run('vwap', rows, {}).vwap, [null, null, 7 / 3]);
});

// ---- Oscillators ----

function refRsi(x, p) {
  const out = Array(x.length).fill(null);
  let up = 0;
  let down = 0;
  for (let i = 1; i < x.length; i++) {
    const d = x[i] - x[i - 1];
    const u = Math.max(d, 0);
    const dn = Math.max(-d, 0);
    if (i < p) {
      up += u;
      down += dn;
    } else if (i === p) {
      up = (up + u) / p;
      down = (down + dn) / p;
    } else {
      up = (up * (p - 1) + u) / p;
      down = (down * (p - 1) + dn) / p;
    }
    if (i >= p) out[i] = down === 0 ? (up === 0 ? 50 : 100) : 100 * (up / (up + down));
  }
  return out;
}

test('rsi: Wilder smoothing by hand', () => {
  const r = run('rsi', fromCloses([10, 11, 10, 12]), { period: 2 });
  closeTo(r.rsi, [null, null, 50, 100 - 100 / (1 + 1.25 / 0.25)], 'rsi');
});

test('rsi: slow reference, extremes and flat', () => {
  const bars = randomBars(300, 8);
  for (const period of [2, 14, 30]) closeTo(run('rsi', bars, { period }).rsi, refRsi(col(bars, C), period), `rsi ${period}`);
  assert.equal(run('rsi', fromCloses([1, 2, 3, 4, 5, 6]), { period: 3 }).rsi[5], 100);
  assert.equal(run('rsi', fromCloses([6, 5, 4, 3, 2, 1]), { period: 3 }).rsi[5], 0);
  const flat = run('rsi', flatBars(30), {}).rsi;
  assert.deepEqual(flat.slice(0, 14), nulls(14));
  assert.ok(flat.slice(14).every((v) => v === 50));
});

test('macd: MT5 variant is a histogram of fast EMA minus slow EMA with an SMA signal', () => {
  const bars = randomBars(200, 12);
  const price = col(bars, C);
  const fast = refMa(price, 12, 'ema');
  const slow = refMa(price, 26, 'ema');
  const line = price.map((_, i) => (slow[i] === null ? null : fast[i] - slow[i]));
  const r = run('macd', bars, {});
  closeTo(r.hist, line, 'hist');
  assert.ok(r.macd.every((v) => v === null));
  const signal = line.map((_, i) => (i < 25 + 8 ? null : line.slice(i - 8, i + 1).reduce((a, b) => a + b, 0) / 9));
  closeTo(r.signal, signal, 'signal');
});

test('macd: TradingView variant has an EMA signal and a difference histogram', () => {
  const bars = randomBars(200, 12);
  const price = col(bars, C);
  const fast = refMa(price, 12, 'ema');
  const slow = refMa(price, 26, 'ema');
  const line = price.map((_, i) => (slow[i] === null ? null : fast[i] - slow[i]));
  const r = run('macd', bars, { variant: 'tradingview' });
  closeTo(r.macd, line, 'macd');
  const k = 2 / 10;
  const signal = Array(200).fill(null);
  let e = line[25];
  for (let i = 26; i < 200; i++) {
    e = line[i] * k + e * (1 - k);
    if (i >= 25 + 8) signal[i] = e;
  }
  closeTo(r.signal, signal, 'signal');
  closeTo(r.hist, signal.map((s, i) => (s === null ? null : line[i] - s)), 'hist');
});

function refStochastic(bars, k, d, slowing, method, field) {
  const n = bars.length;
  const hi = field === 'closeclose' ? col(bars, C) : col(bars, H);
  const lo = field === 'closeclose' ? col(bars, C) : col(bars, L);
  const c = col(bars, C);
  const main = Array(n).fill(null);
  for (let i = k + slowing - 2; i < n; i++) {
    let a = 0;
    let b = 0;
    for (let j = i - slowing + 1; j <= i; j++) {
      a += c[j] - refMin(lo, j, k);
      b += refMax(hi, j, k) - refMin(lo, j, k);
    }
    main[i] = b === 0 ? 100 : (a / b) * 100;
  }
  const first = k + slowing - 2;
  const tail = refMa(main.slice(first), d, method);
  return { main, signal: [...Array(first).fill(null), ...tail] };
}

test('stochastic: slow reference for every method and both price fields', () => {
  const bars = randomBars(200, 14);
  for (const method of ['sma', 'ema', 'smma', 'lwma']) {
    for (const field of ['lowhigh', 'closeclose']) {
      const r = run('stochastic', bars, { kPeriod: 5, dPeriod: 3, slowing: 3, method, field });
      const ref = refStochastic(bars, 5, 3, 3, method, field);
      closeTo(r.main, ref.main, `main ${method}/${field}`);
      closeTo(r.signal, ref.signal, `signal ${method}/${field}`);
    }
  }
});

test('stochastic: hand case and flat window gives 100', () => {
  const bars = fromOhlcv([[0, 10, 0, 5, 1], [0, 12, 2, 9, 1], [0, 14, 4, 12, 1]]);
  const r = run('stochastic', bars, { kPeriod: 3, dPeriod: 1, slowing: 1 });
  closeTo(r.main, [null, null, ((12 - 0) / (14 - 0)) * 100], 'main');
  assert.equal(run('stochastic', flatBars(20), {}).main[10], 100);
});

test('atr: MT5 is an SMA of the true range from bar 1', () => {
  const bars = fromOhlcv([[0, 10, 8, 9, 1], [0, 12, 9, 11, 1], [0, 13, 10, 12, 1], [0, 9, 7, 8, 1]]);
  // true ranges from bar 1: 12-9=3, 13-10=3, max(9,12)-min(7,12)=5
  const { atr } = run('atr', bars, { period: 2 });
  closeTo(atr, [null, null, 3, 4], 'atr');
});

test('atr: Wilder variant starts at period-1 and smooths with RMA', () => {
  const bars = randomBars(100, 15);
  const tr = bars.map((b, i) => (i === 0 ? b[H] - b[L] : Math.max(b[H], bars[i - 1][C]) - Math.min(b[L], bars[i - 1][C])));
  const { atr } = run('atr', bars, { period: 14, variant: 'wilder' });
  assert.equal(atr[12], null);
  closeTo(atr, refMa(tr, 14, 'smma'), 'wilder atr');
});

test('atr: slow reference and flat prices', () => {
  const bars = randomBars(120, 16);
  const tr = bars.map((b, i) => (i === 0 ? null : Math.max(b[H], bars[i - 1][C]) - Math.min(b[L], bars[i - 1][C])));
  const ref = tr.map((_, i) => (i < 14 ? null : tr.slice(i - 13, i + 1).reduce((a, b) => a + b, 0) / 14));
  closeTo(run('atr', bars, {}).atr, ref, 'atr');
  assert.ok(run('atr', flatBars(40), {}).atr.slice(14).every((v) => v === 0));
});

function refAdx(bars, p, variant) {
  const n = bars.length;
  const plus = [0];
  const minus = [0];
  const tr = [0];
  for (let i = 1; i < n; i++) {
    const up = bars[i][H] - bars[i - 1][H];
    const down = bars[i - 1][L] - bars[i][L];
    plus.push(up > down && up > 0 ? up : 0);
    minus.push(down > up && down > 0 ? down : 0);
    tr.push(Math.max(bars[i][H] - bars[i][L], Math.abs(bars[i][H] - bars[i - 1][C]), Math.abs(bars[i][L] - bars[i - 1][C])));
  }
  const pdi = Array(n).fill(null);
  const mdi = Array(n).fill(null);
  const adx = Array(n).fill(null);
  const dx = (a, b) => (a + b === 0 ? 0 : (100 * Math.abs(a - b)) / (a + b));
  if (variant === 'mt5') {
    const k = 2 / (p + 1);
    let a = 0;
    let b = 0;
    let s = 0;
    for (let i = 1; i < n; i++) {
      a = k * (tr[i] ? (100 * plus[i]) / tr[i] : 0) + (1 - k) * a;
      b = k * (tr[i] ? (100 * minus[i]) / tr[i] : 0) + (1 - k) * b;
      s = k * dx(a, b) + (1 - k) * s;
      if (i >= p) {
        pdi[i] = a;
        mdi[i] = b;
      }
      if (i >= 2 * p) adx[i] = s;
    }
    return { adx, pdi, mdi };
  }
  // Wilder: running sums as in the book, ADX = average of the first p DX, then smoothed.
  let sp = plus.slice(1, p + 1).reduce((x, y) => x + y, 0);
  let sm = minus.slice(1, p + 1).reduce((x, y) => x + y, 0);
  let st = tr.slice(1, p + 1).reduce((x, y) => x + y, 0);
  const dxs = [];
  for (let i = p; i < n; i++) {
    if (i > p) {
      sp = sp - sp / p + plus[i];
      sm = sm - sm / p + minus[i];
      st = st - st / p + tr[i];
    }
    pdi[i] = (100 * sp) / st;
    mdi[i] = (100 * sm) / st;
    dxs.push(dx(pdi[i], mdi[i]));
    if (dxs.length === p) adx[i] = dxs.reduce((x, y) => x + y, 0) / p;
    else if (dxs.length > p) adx[i] = (adx[i - 1] * (p - 1) + dxs[dxs.length - 1]) / p;
  }
  return { adx, pdi, mdi };
}

test('adx: both variants against the slow reference', () => {
  const bars = randomBars(300, 17);
  for (const variant of ['mt5', 'wilder']) {
    for (const period of [5, 14]) {
      const r = run('adx', bars, { period, variant });
      const ref = refAdx(bars, period, variant);
      closeTo(r.adx, ref.adx, `adx ${variant}/${period}`);
      closeTo(r.plusDi, ref.pdi, `+DI ${variant}/${period}`);
      closeTo(r.minusDi, ref.mdi, `-DI ${variant}/${period}`);
    }
  }
});

test('adx: first values (MT5 starts DI at period and ADX at 2*period) and flat prices', () => {
  const r = run('adx', randomBars(100, 18), { period: 14 });
  assert.equal(r.plusDi[13], null);
  assert.ok(r.plusDi[14] !== null);
  assert.equal(r.adx[27], null);
  assert.ok(r.adx[28] !== null);
  for (const variant of ['mt5', 'wilder']) {
    const f = run('adx', flatBars(80), { variant });
    assert.ok(f.adx.every((v) => v === null || v === 0), variant);
    assert.ok(f.plusDi.every((v) => v === null || v === 0), variant);
  }
});

test('cci: hand case, slow reference and flat prices', () => {
  const bars = fromOhlcv([[0, 3, 3, 3, 1], [0, 6, 6, 6, 1], [0, 9, 9, 9, 1]]);
  // typical prices 3 6 9, mean 6, mean deviation 2, CCI = 3 / (0.015 * 2)
  closeTo(run('cci', bars, { period: 3 }).cci, [null, null, 3 / (0.015 * 2)], 'cci');
  const rnd = randomBars(150, 19);
  const tp = refPrice(rnd, 'typical');
  const ref = tp.map((_, i) => {
    if (i < 13) return null;
    const w = tp.slice(i - 13, i + 1);
    const m = w.reduce((a, b) => a + b, 0) / 14;
    const md = w.reduce((a, b) => a + Math.abs(b - m), 0) / 14;
    return (tp[i] - m) / (0.015 * md);
  });
  closeTo(run('cci', rnd, {}).cci, ref, 'cci');
  assert.ok(run('cci', flatBars(60, 1.1), {}).cci.slice(13).every((v) => v === 0));
  assert.ok(run('cci', flatBars(60, 77777.77), {}).cci.slice(13).every((v) => v === 0));
});

test('momentum: price over the price period bars ago, times 100', () => {
  const r = run('momentum', fromCloses([10, 11, 12, 9]), { period: 2 });
  closeTo(r.mom, [null, null, 120, (9 * 100) / 11], 'momentum');
});

test('wpr: hand case, flat window repeats the previous value', () => {
  const bars = fromOhlcv([[0, 10, 0, 5, 1], [0, 10, 0, 7, 1], [0, 10, 0, 2, 1]]);
  closeTo(run('wpr', bars, { period: 3 }).wpr, [null, null, -80], 'wpr');
  const seq = fromOhlcv([[5, 8, 2, 4, 1], [5, 8, 2, 6, 1], [5, 8, 2, 8, 1], [5, 5, 5, 5, 1], [5, 5, 5, 5, 1], [5, 5, 5, 5, 1], [5, 5, 5, 5, 1]]);
  const w = run('wpr', seq, { period: 3 }).wpr;
  assert.equal(w[3], (-(8 - 5) * 100) / (8 - 2));
  assert.equal(w[6], w[5]);
  assert.ok(run('wpr', flatBars(20), {}).wpr.slice(13).every((v) => v === 0));
});

test('ao: SMA 5 minus SMA 34 of the median, colour by rise against the previous bar', () => {
  const bars = randomBars(120, 20);
  const med = refPrice(bars, 'median');
  const fast = refSma(med, 5);
  const slow = refSma(med, 34);
  const r = run('ao', bars, {});
  let prev = 0;
  for (let i = 0; i < bars.length; i++) {
    if (slow[i] === null) {
      assert.equal(r.up[i], null);
      assert.equal(r.down[i], null);
      continue;
    }
    const ao = fast[i] - slow[i];
    const rising = ao > prev;
    assert.ok(Math.abs((rising ? r.up[i] : r.down[i]) - ao) < 1e-12, `ao ${i}`);
    assert.equal(rising ? r.down[i] : r.up[i], null);
    prev = ao;
  }
  assert.equal(r.up[32] ?? r.down[32], null);
  assert.ok((r.up[33] ?? r.down[33]) !== null);
});

test('stddev: all methods against the slow reference, with shift', () => {
  const bars = randomBars(150, 22);
  const price = col(bars, C);
  for (const method of ['sma', 'ema', 'smma', 'lwma']) {
    const p = 10;
    let avg;
    if (method === 'sma' || method === 'lwma') avg = refMa(price, p, method);
    else {
      // EMA and SMMA seed with the SMA of the first window
      avg = Array(price.length).fill(null);
      avg[p - 1] = refSma(price, p)[p - 1];
      for (let i = p; i < price.length; i++) avg[i] = method === 'ema' ? price[i] * (2 / (p + 1)) + avg[i - 1] * (1 - 2 / (p + 1)) : (avg[i - 1] * (p - 1) + price[i]) / p;
    }
    const ref = avg.map((m, i) => (m === null ? null : Math.sqrt(price.slice(i - p + 1, i + 1).reduce((a, x) => a + (x - m) ** 2, 0) / p)));
    const r = compute('stddev', bars, { period: p, method, shift: 3 });
    closeTo(r.values.dev, ref, `stddev ${method}`);
    assert.equal(r.offsets.dev, 3);
  }
  assert.ok(run('stddev', flatBars(40), {}).dev.slice(19).every((v) => v < 1e-12));
});

// ---- Volume ----

test('obv: first bar is its own volume, then add, subtract or keep', () => {
  const bars = fromCloses([5, 6, 6, 4, 7], [10, 20, 30, 40, 50]);
  assert.deepEqual(run('obv', bars, {}).obv, [10, 30, 30, -10, 40]);
});

test('mfi: hand case and the MT5 value without negative flow', () => {
  // typical prices 10, 11, 10, 12 with volumes 5, 4, 3, 2
  const bars = fromOhlcv([[0, 10, 10, 10, 5], [0, 11, 11, 11, 4], [0, 10, 10, 10, 3], [0, 12, 12, 12, 2]]);
  const positive = 11 * 4 + 12 * 2;
  const negative = 10 * 3;
  closeTo(run('mfi', bars, { period: 3 }).mfi, [null, null, null, 100 - 100 / (1 + positive / negative)], 'mfi');
  assert.equal(run('mfi', fromCloses([1, 2, 3, 4]), { period: 3 }).mfi[3], 100);
  assert.equal(run('mfi', flatBars(30), {}).mfi[20], 100);
  assert.equal(run('mfi', flatBars(30, 1, 0), {}).mfi[20], 100);
});

test('volume: colours by volume change (MT5) or by candle direction', () => {
  const bars = fromOhlcv([[1, 2, 1, 2, 10], [2, 3, 1, 1, 20], [1, 2, 1, 2, 20], [2, 2, 1, 2, 5]]);
  const mt5 = run('volume', bars, {});
  assert.deepEqual(mt5.up, [10, 20, null, null]);
  assert.deepEqual(mt5.down, [null, null, 20, 5]);
  const candle = run('volume', bars, { colorBy: 'candle' });
  assert.deepEqual(candle.up, [10, null, 20, 5]);
  assert.deepEqual(candle.down, [null, 20, null, null]);
});

// ---- Speed ----

test('speed: 5000 bars, every indicator within the budget', () => {
  const bars = randomBars(5000, 99);
  const rows = [];
  let worst = 0;
  for (const e of INDICATORS) {
    const variants = [{ label: e.id, params: defaultParams(e) }];
    for (const p of e.params) {
      if (p.type === 'choice' && p.key === 'variant') variants.push({ label: `${e.id}/${p.options[1].value}`, params: { ...defaultParams(e), [p.key]: p.options[1].value } });
    }
    for (const v of variants) {
      e.calc(bars, v.params); // warm up
      let best = Infinity;
      for (let k = 0; k < 5; k++) {
        const t = performance.now();
        e.calc(bars, v.params);
        best = Math.min(best, performance.now() - t);
      }
      rows.push(`${v.label.padEnd(24)} ${best.toFixed(2)} ms`);
      worst = Math.max(worst, best);
      assert.ok(best < 15, `${v.label} took ${best.toFixed(1)} ms`);
    }
  }
  if (process.env.INDICATOR_TIMING) console.log(rows.join('\n'), `\nworst ${worst.toFixed(2)} ms`);
});
