// Chart indicators computed from candles with MetaTrader 5 definitions (no dependencies).
//
// Usage:
//   import { INDICATORS, compute, defaultParams } from './indicators.js';
//   const { values, offsets } = compute('rsi', bars, { period: 14 });
//
// bars: rows [sec, open, high, low, close, tick_volume], oldest first.
// Result: values[plotKey] is an array as long as bars, null where there is no value.
//         offsets[plotKey] is a bar shift: the value at index i belongs to bar i + offset
//         (positive = into the future, negative = into the past). The chart maps that to a
//         time; this module never invents times.
//
// Plot colour indices point into a palette owned by the UI. Suggested order:
//   0 blue, 1 orange, 2 green, 3 red, 4 purple, 5 teal, 6 yellow, 7 grey.

const ROW_TIME = 0;
const ROW_OPEN = 1;
const ROW_HIGH = 2;
const ROW_LOW = 3;
const ROW_CLOSE = 4;
const ROW_VOLUME = 5;

export const GROUPS = ['Tren', 'Osilator', 'Volume', 'Volatilitas'];

export const APPLIED_PRICES = [
  { value: 'close', label: 'Penutupan (Close)' },
  { value: 'open', label: 'Pembukaan (Open)' },
  { value: 'high', label: 'Tertinggi (High)' },
  { value: 'low', label: 'Terendah (Low)' },
  { value: 'median', label: 'Median (H+L)/2' },
  { value: 'typical', label: 'Typical (H+L+C)/3' },
  { value: 'weighted', label: 'Weighted (H+L+2C)/4' },
];

export const MA_METHODS = [
  { value: 'sma', label: 'Sederhana (SMA)' },
  { value: 'ema', label: 'Eksponensial (EMA)' },
  { value: 'smma', label: 'Smoothed (SMMA)' },
  { value: 'lwma', label: 'Terbobot linear (LWMA)' },
];

// ---- Series helpers: Float64Array with NaN as "no value" ----

function nanArray(n) {
  return new Float64Array(n).fill(NaN);
}

/** Splits the rows into one typed array per column. */
function columns(bars) {
  const n = bars.length;
  const c = {
    n,
    time: new Float64Array(n),
    open: new Float64Array(n),
    high: new Float64Array(n),
    low: new Float64Array(n),
    close: new Float64Array(n),
    volume: new Float64Array(n),
  };
  for (let i = 0; i < n; i++) {
    const row = bars[i];
    c.time[i] = row[ROW_TIME];
    c.open[i] = row[ROW_OPEN];
    c.high[i] = row[ROW_HIGH];
    c.low[i] = row[ROW_LOW];
    c.close[i] = row[ROW_CLOSE];
    c.volume[i] = row[ROW_VOLUME];
  }
  return c;
}

/** The series MT5 calls the applied price. */
function appliedPrice(c, kind) {
  if (kind === 'open') return c.open;
  if (kind === 'high') return c.high;
  if (kind === 'low') return c.low;
  if (kind === 'close') return c.close;
  const out = new Float64Array(c.n);
  for (let i = 0; i < c.n; i++) {
    if (kind === 'median') out[i] = (c.high[i] + c.low[i]) / 2;
    else if (kind === 'typical') out[i] = (c.high[i] + c.low[i] + c.close[i]) / 3;
    else out[i] = (c.high[i] + c.low[i] + 2 * c.close[i]) / 4; // weighted
  }
  return out;
}

function firstFinite(src) {
  let i = 0;
  while (i < src.length && !Number.isFinite(src[i])) i++;
  return i;
}

/**
 * Moving average of a series that may start with NaN. The first value shows at
 * begin + period - 1. EMA seeds with the first price (MT5 iMA), unless smaSeed is set:
 * then it seeds with the SMA of the first window (the StdDev sample does that).
 */
function movingAverage(src, period, method, smaSeed = false) {
  const n = src.length;
  const out = nanArray(n);
  const begin = firstFinite(src);
  const first = begin + period - 1;
  if (first >= n) return out;
  if (method === 'ema') {
    const k = 2 / (period + 1);
    let prev;
    let from;
    if (smaSeed) {
      let sum = 0;
      for (let i = begin; i <= first; i++) sum += src[i];
      prev = sum / period;
      out[first] = prev;
      from = first + 1;
    } else {
      prev = src[begin];
      from = begin + 1;
      if (first === begin) out[begin] = prev;
    }
    for (let i = from; i < n; i++) {
      prev = src[i] * k + prev * (1 - k);
      if (i >= first) out[i] = prev;
    }
  } else if (method === 'lwma') {
    const weight = (period * (period + 1)) / 2;
    let sum = 0;
    let plain = 0;
    for (let i = begin, w = 1; i <= first; i++, w++) {
      sum += src[i] * w;
      plain += src[i];
    }
    out[first] = sum / weight;
    for (let i = first + 1; i < n; i++) {
      sum = sum - plain + src[i] * period;
      plain = plain - src[i - period] + src[i];
      out[i] = sum / weight;
    }
  } else {
    let sum = 0;
    for (let i = begin; i <= first; i++) sum += src[i];
    let prev = sum / period;
    out[first] = prev;
    for (let i = first + 1; i < n; i++) {
      if (method === 'smma') prev = (prev * (period - 1) + src[i]) / period;
      else prev += (src[i] - src[i - period]) / period; // sma
      out[i] = prev;
    }
  }
  return out;
}

/** Simple average of each window, summed afresh so equal prices give an exact mean. */
function simpleAverageExact(src, period) {
  const out = nanArray(src.length);
  for (let i = period - 1; i < src.length; i++) {
    let sum = 0;
    for (let j = 0; j < period; j++) sum += src[i - j];
    out[i] = sum / period;
  }
  return out;
}

/** Population standard deviation of each window around the given average. */
function deviationAround(src, avg, period) {
  const out = nanArray(src.length);
  for (let i = period - 1; i < src.length; i++) {
    if (!Number.isFinite(avg[i])) continue;
    let sum = 0;
    for (let j = 0; j < period; j++) {
      const d = src[i - j] - avg[i];
      sum += d * d;
    }
    out[i] = Math.sqrt(sum / period);
  }
  return out;
}

/** Highest (or lowest) value of each full window. */
function windowExtreme(src, period, wantMax) {
  const out = nanArray(src.length);
  for (let i = period - 1; i < src.length; i++) {
    let best = src[i];
    for (let j = 1; j < period; j++) {
      const v = src[i - j];
      if (wantMax ? v > best : v < best) best = v;
    }
    out[i] = best;
  }
  return out;
}

/** Wilder smoothing (TradingView rma): SMA seed after `period` values, then (prev*(p-1)+x)/p. */
function wilder(src, period) {
  return movingAverage(src, period, 'smma');
}

/** True range; the first bar has no previous close, so it is high - low when allowed. */
function trueRange(c, firstIsRange) {
  const out = nanArray(c.n);
  if (c.n > 0 && firstIsRange) out[0] = c.high[0] - c.low[0];
  for (let i = 1; i < c.n; i++) {
    const pc = c.close[i - 1];
    out[i] = Math.max(c.high[i], pc) - Math.min(c.low[i], pc);
  }
  return out;
}

// ---- Calculations: (columns, params) -> { values: {key: Float64Array}, offsets?: {key: shift} } ----

function calcMovingAverage(c, p) {
  const ma = movingAverage(appliedPrice(c, p.price), p.period, p.method);
  return { values: { ma }, offsets: { ma: p.shift } };
}

function calcBollinger(c, p) {
  const price = appliedPrice(c, p.price);
  const basis = simpleAverageExact(price, p.period);
  const dev = deviationAround(price, basis, p.period);
  const upper = nanArray(c.n);
  const lower = nanArray(c.n);
  for (let i = 0; i < c.n; i++) {
    upper[i] = basis[i] + p.deviation * dev[i];
    lower[i] = basis[i] - p.deviation * dev[i];
  }
  return {
    values: { upper, basis, lower },
    offsets: { upper: p.shift, basis: p.shift, lower: p.shift },
  };
}

function calcEnvelopes(c, p) {
  const ma = movingAverage(appliedPrice(c, p.price), p.period, p.method);
  const upper = nanArray(c.n);
  const lower = nanArray(c.n);
  for (let i = 0; i < c.n; i++) {
    upper[i] = (1 + p.deviation / 100) * ma[i];
    lower[i] = (1 - p.deviation / 100) * ma[i];
  }
  return { values: { upper, lower }, offsets: { upper: p.shift, lower: p.shift } };
}

function calcParabolicSar(c, p) {
  const { n, high, low } = c;
  const sar = nanArray(n);
  if (n < 3) return { values: { sar } };
  const ep = new Float64Array(n);
  const af = new Float64Array(n);
  const extreme = (arr, from, to, wantMax) => {
    let best = arr[from];
    for (let k = from + 1; k <= to; k++) if (wantMax ? arr[k] > best : arr[k] < best) best = arr[k];
    return best;
  };
  let long = false; // MT5 starts as a downtrend
  let lastReversal = 0;
  af[0] = af[1] = p.step;
  sar[0] = high[0];
  sar[1] = extreme(high, 0, 1, true);
  ep[0] = ep[1] = low[1];
  // The last bar only receives the value computed from the bar before it.
  for (let i = 1; i < n - 1; i++) {
    if (long && sar[i] > low[i]) {
      long = false;
      sar[i] = extreme(high, lastReversal, i, true);
      ep[i] = low[i];
      af[i] = p.step;
      lastReversal = i;
    } else if (!long && sar[i] < high[i]) {
      long = true;
      sar[i] = extreme(low, lastReversal, i, false);
      ep[i] = high[i];
      af[i] = p.step;
      lastReversal = i;
    }
    if (i !== lastReversal) {
      const newExtreme = long ? high[i] > ep[i - 1] : low[i] < ep[i - 1];
      if (newExtreme) {
        ep[i] = long ? high[i] : low[i];
        af[i] = Math.min(af[i - 1] + p.step, p.maximum);
      } else {
        ep[i] = ep[i - 1];
        af[i] = af[i - 1];
      }
    }
    let next = sar[i] + af[i] * (ep[i] - sar[i]);
    if (long) {
      if (next > low[i] || next > low[i - 1]) next = Math.min(low[i], low[i - 1]);
    } else if (next < high[i] || next < high[i - 1]) {
      next = Math.max(high[i], high[i - 1]);
    }
    sar[i + 1] = next;
  }
  return { values: { sar } };
}

function calcIchimoku(c, p) {
  const mid = (period) => {
    const hi = windowExtreme(c.high, period, true);
    const lo = windowExtreme(c.low, period, false);
    const out = nanArray(c.n);
    for (let i = 0; i < c.n; i++) out[i] = (hi[i] + lo[i]) / 2;
    return out;
  };
  const tenkan = mid(p.tenkan);
  const kijun = mid(p.kijun);
  const spanB = mid(p.senkou);
  const spanA = nanArray(c.n);
  for (let i = 0; i < c.n; i++) spanA[i] = (tenkan[i] + kijun[i]) / 2;
  return {
    values: { tenkan, kijun, spanA, spanB, chikou: c.close },
    offsets: { spanA: p.kijun, spanB: p.kijun, chikou: -p.kijun },
  };
}

function calcAlligator(c, p) {
  const price = appliedPrice(c, p.price);
  return {
    values: {
      jaws: movingAverage(price, p.jawsPeriod, p.method),
      teeth: movingAverage(price, p.teethPeriod, p.method),
      lips: movingAverage(price, p.lipsPeriod, p.method),
    },
    offsets: { jaws: p.jawsShift, teeth: p.teethShift, lips: p.lipsShift },
  };
}

function calcFractals(c) {
  const { n, high, low } = c;
  const up = nanArray(n);
  const down = nanArray(n);
  // A fractal needs two bars on each side, so the newest two bars never carry one.
  for (let i = 2; i < n - 2; i++) {
    if (high[i] > high[i + 1] && high[i] > high[i + 2] && high[i] >= high[i - 1] && high[i] >= high[i - 2]) {
      up[i] = high[i];
    }
    if (low[i] < low[i + 1] && low[i] < low[i + 2] && low[i] <= low[i - 1] && low[i] <= low[i - 2]) {
      down[i] = low[i];
    }
  }
  return { values: { up, down } };
}

function calcSupertrend(c, p) {
  const { n, high, low, close } = c;
  const up = nanArray(n); // line while the trend is up (under the price)
  const down = nanArray(n); // line while the trend is down (over the price)
  const atr = wilder(trueRange(c, true), p.period);
  let prevUpper = 0;
  let prevLower = 0;
  let prevLine = NaN;
  let prevAtrKnown = false;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(atr[i])) continue;
    const mid = (high[i] + low[i]) / 2;
    let upper = mid + p.factor * atr[i];
    let lower = mid - p.factor * atr[i];
    const prevClose = i > 0 ? close[i - 1] : NaN;
    if (prevAtrKnown && !(lower > prevLower || prevClose < prevLower)) lower = prevLower;
    if (prevAtrKnown && !(upper < prevUpper || prevClose > prevUpper)) upper = prevUpper;
    let rising; // direction: true = up trend
    if (!prevAtrKnown) rising = false;
    else if (prevLine === prevUpper) rising = close[i] > upper;
    else rising = !(close[i] < lower);
    const line = rising ? lower : upper;
    if (rising) up[i] = line;
    else down[i] = line;
    prevUpper = upper;
    prevLower = lower;
    prevLine = line;
    prevAtrKnown = true;
  }
  return { values: { up, down } };
}

function calcVwap(c) {
  const vwap = nanArray(c.n);
  let day = NaN;
  let money = 0;
  let volume = 0;
  for (let i = 0; i < c.n; i++) {
    const d = Math.floor(c.time[i] / 86400);
    if (d !== day) {
      day = d;
      money = 0;
      volume = 0;
    }
    money += ((c.high[i] + c.low[i] + c.close[i]) / 3) * c.volume[i];
    volume += c.volume[i];
    if (volume > 0) vwap[i] = money / volume;
  }
  return { values: { vwap } };
}

function calcDonchian(c, p) {
  const upper = windowExtreme(c.high, p.period, true);
  const lower = windowExtreme(c.low, p.period, false);
  const basis = nanArray(c.n);
  for (let i = 0; i < c.n; i++) basis[i] = (upper[i] + lower[i]) / 2;
  return { values: { upper, basis, lower } };
}

function calcRsi(c, p) {
  const price = appliedPrice(c, p.price);
  const rsi = nanArray(c.n);
  const period = p.period;
  if (c.n <= period) return { values: { rsi } };
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = price[i] - price[i - 1];
    if (diff > 0) gain += diff;
    else loss -= diff;
  }
  gain /= period;
  loss /= period;
  const toRsi = () => (loss !== 0 ? 100 - 100 / (1 + gain / loss) : gain !== 0 ? 100 : 50);
  rsi[period] = toRsi();
  for (let i = period + 1; i < c.n; i++) {
    const diff = price[i] - price[i - 1];
    gain = (gain * (period - 1) + (diff > 0 ? diff : 0)) / period;
    loss = (loss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
    rsi[i] = toRsi();
  }
  return { values: { rsi } };
}

function calcMacd(c, p) {
  const price = appliedPrice(c, p.price);
  const fast = movingAverage(price, p.fast, 'ema');
  const slow = movingAverage(price, p.slow, 'ema');
  const line = nanArray(c.n);
  for (let i = 0; i < c.n; i++) line[i] = fast[i] - slow[i];
  const none = nanArray(c.n);
  if (p.variant === 'tradingview') {
    const signal = movingAverage(line, p.signal, 'ema');
    const hist = nanArray(c.n);
    for (let i = 0; i < c.n; i++) hist[i] = line[i] - signal[i];
    return { values: { hist, macd: line, signal } };
  }
  // MT5: the histogram is the MACD itself, the signal is its SMA, no separate line.
  return { values: { hist: line, macd: none, signal: movingAverage(line, p.signal, 'sma') } };
}

function calcStochastic(c, p) {
  const { n, high, low, close } = c;
  const closeOnly = p.field === 'closeclose';
  const top = windowExtreme(closeOnly ? close : high, p.kPeriod, true);
  const bottom = windowExtreme(closeOnly ? close : low, p.kPeriod, false);
  const main = nanArray(n);
  for (let i = p.kPeriod - 1 + p.slowing - 1; i < n; i++) {
    let below = 0;
    let range = 0;
    for (let j = 0; j < p.slowing; j++) {
      below += close[i - j] - bottom[i - j];
      range += top[i - j] - bottom[i - j];
    }
    main[i] = range === 0 ? 100 : (below / range) * 100;
  }
  return { values: { main, signal: movingAverage(main, p.dPeriod, p.method) } };
}

function calcAtr(c, p) {
  const atr = nanArray(c.n);
  if (p.variant === 'wilder') return { values: { atr: wilder(trueRange(c, true), p.period) } };
  // MT5: simple average of the true range; the first bar has no true range.
  const tr = trueRange(c, false);
  const period = p.period;
  if (c.n <= period) return { values: { atr } };
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  atr[period] = sum / period;
  for (let i = period + 1; i < c.n; i++) {
    atr[i] = atr[i - 1] + (tr[i] - tr[i - period]) / period;
  }
  return { values: { atr } };
}

/** Raw directional movement and true range per bar, from bar 1. */
function directionalMovement(c) {
  const plus = nanArray(c.n);
  const minus = nanArray(c.n);
  const tr = trueRange(c, false);
  for (let i = 1; i < c.n; i++) {
    let up = Math.max(c.high[i] - c.high[i - 1], 0);
    let down = Math.max(c.low[i - 1] - c.low[i], 0);
    if (up > down) down = 0;
    else if (up < down) up = 0;
    else up = down = 0;
    plus[i] = up;
    minus[i] = down;
  }
  return { plus, minus, tr };
}

function calcAdx(c, p) {
  const { n } = c;
  const adx = nanArray(n);
  const plusDi = nanArray(n);
  const minusDi = nanArray(n);
  const period = p.period;
  const { plus, minus, tr } = directionalMovement(c);
  const dx = (a, b) => (a + b !== 0 ? (100 * Math.abs(a - b)) / (a + b) : 0);
  if (p.variant === 'wilder') {
    const sPlus = wilder(plus, period);
    const sMinus = wilder(minus, period);
    const sTr = wilder(tr, period);
    const raw = nanArray(n);
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(sTr[i])) continue;
      plusDi[i] = sTr[i] !== 0 ? (100 * sPlus[i]) / sTr[i] : 0;
      minusDi[i] = sTr[i] !== 0 ? (100 * sMinus[i]) / sTr[i] : 0;
      raw[i] = dx(plusDi[i], minusDi[i]);
    }
    return { values: { adx: wilder(raw, period), plusDi, minusDi } };
  }
  // MT5: every line is an EMA (alpha 2/(period+1)) that starts from zero on bar 0.
  const k = 2 / (period + 1);
  let pdi = 0;
  let ndi = 0;
  let smooth = 0;
  for (let i = 1; i < n; i++) {
    const pd = tr[i] !== 0 ? (100 * plus[i]) / tr[i] : 0;
    const nd = tr[i] !== 0 ? (100 * minus[i]) / tr[i] : 0;
    pdi = pd * k + pdi * (1 - k);
    ndi = nd * k + ndi * (1 - k);
    smooth = dx(pdi, ndi) * k + smooth * (1 - k);
    if (i >= period) {
      plusDi[i] = pdi;
      minusDi[i] = ndi;
    }
    if (i >= 2 * period) adx[i] = smooth;
  }
  return { values: { adx, plusDi, minusDi } };
}

function calcCci(c, p) {
  const price = appliedPrice(c, p.price);
  const cci = nanArray(c.n);
  const avg = simpleAverageExact(price, p.period);
  for (let i = p.period - 1; i < c.n; i++) {
    let dev = 0;
    for (let j = 0; j < p.period; j++) dev += Math.abs(price[i - j] - avg[i]);
    dev = (dev / p.period) * 0.015;
    // Equal prices leave only rounding dust in dev; MT5 treats that case as zero.
    cci[i] = dev > 1e-12 * Math.abs(avg[i]) ? (price[i] - avg[i]) / dev : 0;
  }
  return { values: { cci } };
}

function calcMomentum(c, p) {
  const price = appliedPrice(c, p.price);
  const mom = nanArray(c.n);
  for (let i = p.period; i < c.n; i++) {
    if (price[i - p.period] !== 0) mom[i] = (price[i] * 100) / price[i - p.period];
  }
  return { values: { mom } };
}

function calcWilliamsR(c, p) {
  const wpr = nanArray(c.n);
  const top = windowExtreme(c.high, p.period, true);
  const bottom = windowExtreme(c.low, p.period, false);
  let prev = 0; // MT5 repeats the previous value when the window is flat
  for (let i = p.period - 1; i < c.n; i++) {
    if (top[i] !== bottom[i]) prev = (-(top[i] - c.close[i]) * 100) / (top[i] - bottom[i]);
    wpr[i] = prev;
  }
  return { values: { wpr } };
}

function calcAwesome(c) {
  const median = appliedPrice(c, 'median');
  const fast = movingAverage(median, 5, 'sma');
  const slow = movingAverage(median, 34, 'sma');
  const up = nanArray(c.n);
  const down = nanArray(c.n);
  let prev = 0; // the bar before the first value counts as 0
  for (let i = 0; i < c.n; i++) {
    const ao = fast[i] - slow[i];
    if (!Number.isFinite(ao)) continue;
    if (ao > prev) up[i] = ao;
    else down[i] = ao;
    prev = ao;
  }
  return { values: { up, down } };
}

function calcStdDev(c, p) {
  const price = appliedPrice(c, p.price);
  // EMA and SMMA seed with the SMA of the first window here, as the MT5 sample does.
  const avg = p.method === 'sma' ? simpleAverageExact(price, p.period) : movingAverage(price, p.period, p.method, true);
  return { values: { dev: deviationAround(price, avg, p.period) }, offsets: { dev: p.shift } };
}

function calcObv(c) {
  const obv = nanArray(c.n);
  if (c.n === 0) return { values: { obv } };
  obv[0] = c.volume[0];
  for (let i = 1; i < c.n; i++) {
    if (c.close[i] > c.close[i - 1]) obv[i] = obv[i - 1] + c.volume[i];
    else if (c.close[i] < c.close[i - 1]) obv[i] = obv[i - 1] - c.volume[i];
    else obv[i] = obv[i - 1];
  }
  return { values: { obv } };
}

function calcMfi(c, p) {
  const mfi = nanArray(c.n);
  const tp = appliedPrice(c, 'typical');
  for (let i = p.period; i < c.n; i++) {
    let positive = 0;
    let negative = 0;
    for (let j = 0; j < p.period; j++) {
      const now = i - j;
      const flow = tp[now] * c.volume[now];
      if (tp[now] > tp[now - 1]) positive += flow;
      else if (tp[now] < tp[now - 1]) negative += flow;
    }
    // MT5 shows 100 when there is no negative flow, also with no flow at all.
    mfi[i] = negative !== 0 ? 100 - 100 / (1 + positive / negative) : 100;
  }
  return { values: { mfi } };
}

function calcVolume(c, p) {
  const up = nanArray(c.n);
  const down = nanArray(c.n);
  for (let i = 0; i < c.n; i++) {
    let rising;
    if (p.colorBy === 'candle') rising = c.close[i] >= c.open[i];
    else rising = i === 0 || c.volume[i] > c.volume[i - 1]; // MT5: against the previous bar
    if (rising) up[i] = c.volume[i];
    else down[i] = c.volume[i];
  }
  return { values: { up, down } };
}

// ---- Catalogue ----

const intParam = (key, label, def, min, max) => ({ key, label, type: 'int', default: def, min, max });
const floatParam = (key, label, def, min, max) => ({ key, label, type: 'float', default: def, min, max });
const choiceParam = (key, label, def, options) => ({ key, label, type: 'choice', default: def, options });
const plot = (key, label, kind, color) => ({ key, label, kind, color });

const periodParam = (def, min = 1, max = 1000) => intParam('period', 'Periode', def, min, max);
const shiftParam = () => intParam('shift', 'Pergeseran (shift)', 0, 0, 500);
const methodParam = (def = 'sma', label = 'Metode') => choiceParam('method', label, def, MA_METHODS);
const priceParam = (def = 'close') => choiceParam('price', 'Harga', def, APPLIED_PRICES);

const DEFINITIONS = [
  {
    id: 'ma', name: 'Moving Average', group: 'Tren', pane: 'price',
    params: [periodParam(13), shiftParam(), methodParam(), priceParam()],
    plots: [plot('ma', 'MA', 'line', 0)],
    levels: [],
    run: calcMovingAverage,
  },
  {
    id: 'bb', name: 'Bollinger Bands', group: 'Volatilitas', pane: 'price',
    params: [periodParam(20, 2), shiftParam(), floatParam('deviation', 'Deviasi', 2, 0.1, 10), priceParam()],
    plots: [plot('upper', 'Atas', 'band', 0), plot('basis', 'Tengah', 'line', 1), plot('lower', 'Bawah', 'band', 0)],
    fills: [['upper', 'lower']],
    levels: [],
    run: calcBollinger,
  },
  {
    id: 'envelopes', name: 'Envelopes', group: 'Tren', pane: 'price',
    params: [periodParam(14), shiftParam(), methodParam(), priceParam(), floatParam('deviation', 'Deviasi (%)', 0.1, 0.01, 100)],
    plots: [plot('upper', 'Atas', 'band', 0), plot('lower', 'Bawah', 'band', 3)],
    fills: [['upper', 'lower']],
    levels: [],
    run: calcEnvelopes,
  },
  {
    id: 'sar', name: 'Parabolic SAR', group: 'Tren', pane: 'price',
    params: [floatParam('step', 'Step', 0.02, 0.001, 1), floatParam('maximum', 'Maksimum', 0.2, 0.01, 1)],
    plots: [plot('sar', 'SAR', 'dots', 1)],
    levels: [],
    run: calcParabolicSar,
  },
  {
    id: 'ichimoku', name: 'Ichimoku Kinko Hyo', group: 'Tren', pane: 'price',
    params: [intParam('tenkan', 'Tenkan-sen', 9, 1, 200), intParam('kijun', 'Kijun-sen', 26, 1, 200), intParam('senkou', 'Senkou Span B', 52, 1, 400)],
    plots: [
      plot('tenkan', 'Tenkan-sen', 'line', 3), plot('kijun', 'Kijun-sen', 'line', 0),
      plot('spanA', 'Senkou Span A', 'band', 2), plot('spanB', 'Senkou Span B', 'band', 3),
      plot('chikou', 'Chikou Span', 'line', 5),
    ],
    fills: [['spanA', 'spanB']],
    levels: [],
    run: calcIchimoku,
  },
  {
    id: 'alligator', name: 'Alligator', group: 'Tren', pane: 'price',
    params: [
      intParam('jawsPeriod', 'Periode Jaws', 13, 1, 500), intParam('jawsShift', 'Pergeseran Jaws', 8, 0, 100),
      intParam('teethPeriod', 'Periode Teeth', 8, 1, 500), intParam('teethShift', 'Pergeseran Teeth', 5, 0, 100),
      intParam('lipsPeriod', 'Periode Lips', 5, 1, 500), intParam('lipsShift', 'Pergeseran Lips', 3, 0, 100),
      methodParam('smma'), priceParam('median'),
    ],
    plots: [plot('jaws', 'Jaws', 'line', 0), plot('teeth', 'Teeth', 'line', 3), plot('lips', 'Lips', 'line', 2)],
    levels: [],
    run: calcAlligator,
  },
  {
    id: 'fractals', name: 'Fractals', group: 'Tren', pane: 'price',
    params: [],
    plots: [plot('up', 'Fractal atas', 'dots', 2), plot('down', 'Fractal bawah', 'dots', 3)],
    levels: [],
    run: calcFractals,
  },
  {
    id: 'supertrend', name: 'Supertrend', group: 'Tren', pane: 'price',
    params: [intParam('period', 'Periode ATR', 10, 1, 500), floatParam('factor', 'Pengali (factor)', 3, 0.1, 20)],
    plots: [plot('up', 'Naik', 'line', 2), plot('down', 'Turun', 'line', 3)],
    levels: [],
    run: calcSupertrend,
  },
  {
    id: 'vwap', name: 'VWAP', group: 'Volume', pane: 'price',
    params: [],
    plots: [plot('vwap', 'VWAP', 'line', 4)],
    levels: [],
    run: calcVwap,
  },
  {
    id: 'donchian', name: 'Donchian Channel', group: 'Volatilitas', pane: 'price',
    params: [periodParam(20)],
    plots: [plot('upper', 'Atas', 'band', 0), plot('basis', 'Tengah', 'line', 1), plot('lower', 'Bawah', 'band', 0)],
    fills: [['upper', 'lower']],
    levels: [],
    run: calcDonchian,
  },
  {
    id: 'rsi', name: 'RSI', group: 'Osilator', pane: 'own',
    params: [periodParam(14), priceParam()],
    plots: [plot('rsi', 'RSI', 'line', 4)],
    levels: [30, 70],
    run: calcRsi,
  },
  {
    id: 'macd', name: 'MACD', group: 'Osilator', pane: 'own',
    params: [
      intParam('fast', 'EMA cepat', 12, 1, 500), intParam('slow', 'EMA lambat', 26, 1, 500), intParam('signal', 'Periode sinyal', 9, 1, 500),
      priceParam(),
      choiceParam('variant', 'Versi', 'mt5', [
        { value: 'mt5', label: 'MT5 (histogram = MACD, sinyal SMA)' },
        { value: 'tradingview', label: 'TradingView (sinyal EMA, histogram selisih)' },
      ]),
    ],
    plots: [plot('hist', 'Histogram', 'histogram', 7), plot('macd', 'MACD', 'line', 0), plot('signal', 'Sinyal', 'line', 1)],
    levels: [0],
    run: calcMacd,
  },
  {
    id: 'stochastic', name: 'Stochastic Oscillator', group: 'Osilator', pane: 'own',
    params: [
      intParam('kPeriod', '%K', 5, 1, 500), intParam('dPeriod', '%D', 3, 1, 500), intParam('slowing', 'Slowing', 3, 1, 500),
      methodParam('sma', 'Metode %D'),
      choiceParam('field', 'Harga', 'lowhigh', [
        { value: 'lowhigh', label: 'Low/High' },
        { value: 'closeclose', label: 'Close/Close' },
      ]),
    ],
    plots: [plot('main', '%K', 'line', 0), plot('signal', '%D', 'line', 3)],
    levels: [20, 80],
    run: calcStochastic,
  },
  {
    id: 'atr', name: 'ATR', group: 'Volatilitas', pane: 'own',
    params: [
      periodParam(14),
      choiceParam('variant', 'Versi', 'mt5', [
        { value: 'mt5', label: 'MT5 (SMA dari true range)' },
        { value: 'wilder', label: 'Wilder (TradingView)' },
      ]),
    ],
    plots: [plot('atr', 'ATR', 'line', 0)],
    levels: [],
    run: calcAtr,
  },
  {
    id: 'adx', name: 'ADX', group: 'Osilator', pane: 'own',
    params: [
      periodParam(14),
      choiceParam('variant', 'Versi', 'mt5', [
        { value: 'mt5', label: 'MT5 (EMA)' },
        { value: 'wilder', label: 'Wilder (TradingView)' },
      ]),
    ],
    plots: [plot('adx', 'ADX', 'line', 0), plot('plusDi', '+DI', 'line', 2), plot('minusDi', '-DI', 'line', 3)],
    levels: [],
    run: calcAdx,
  },
  {
    id: 'cci', name: 'CCI', group: 'Osilator', pane: 'own',
    params: [periodParam(14), priceParam('typical')],
    plots: [plot('cci', 'CCI', 'line', 4)],
    levels: [-100, 100],
    run: calcCci,
  },
  {
    id: 'momentum', name: 'Momentum', group: 'Osilator', pane: 'own',
    params: [periodParam(14), priceParam()],
    plots: [plot('mom', 'Momentum', 'line', 4)],
    levels: [100],
    run: calcMomentum,
  },
  {
    id: 'wpr', name: 'Williams %R', group: 'Osilator', pane: 'own',
    params: [periodParam(14, 2)],
    plots: [plot('wpr', '%R', 'line', 4)],
    levels: [-80, -20],
    run: calcWilliamsR,
  },
  {
    id: 'ao', name: 'Awesome Oscillator', group: 'Osilator', pane: 'own',
    params: [],
    plots: [plot('up', 'Naik', 'histogram', 2), plot('down', 'Turun', 'histogram', 3)],
    levels: [0],
    run: calcAwesome,
  },
  {
    id: 'stddev', name: 'Standard Deviation', group: 'Volatilitas', pane: 'own',
    params: [periodParam(20, 2), shiftParam(), methodParam(), priceParam()],
    plots: [plot('dev', 'StdDev', 'line', 0)],
    levels: [],
    run: calcStdDev,
  },
  {
    id: 'obv', name: 'OBV', group: 'Volume', pane: 'own',
    params: [],
    plots: [plot('obv', 'OBV', 'line', 5)],
    levels: [],
    run: calcObv,
  },
  {
    id: 'mfi', name: 'MFI', group: 'Volume', pane: 'own',
    params: [periodParam(14)],
    plots: [plot('mfi', 'MFI', 'line', 5)],
    levels: [20, 80],
    run: calcMfi,
  },
  {
    id: 'volume', name: 'Volume', group: 'Volume', pane: 'own',
    params: [
      choiceParam('colorBy', 'Warna menurut', 'volume', [
        { value: 'volume', label: 'Volume vs bar sebelumnya (MT5)' },
        { value: 'candle', label: 'Arah candle (TradingView)' },
      ]),
    ],
    plots: [plot('up', 'Naik', 'histogram', 2), plot('down', 'Turun', 'histogram', 3)],
    levels: [],
    run: calcVolume,
  },
];

// ---- Public API ----

/** Fills missing or invalid values from the defaults and clamps numbers to their range. */
export function normalizeParams(entry, given = {}) {
  const out = {};
  for (const def of entry.params) {
    const raw = given ? given[def.key] : undefined;
    if (def.type === 'choice') {
      out[def.key] = def.options.some((o) => o.value === raw) ? raw : def.default;
      continue;
    }
    let value = typeof raw === 'number' && Number.isFinite(raw) ? raw : def.default;
    if (def.type === 'int') value = Math.round(value);
    out[def.key] = Math.min(def.max, Math.max(def.min, value));
  }
  return out;
}

export function defaultParams(entry) {
  return Object.fromEntries(entry.params.map((def) => [def.key, def.default]));
}

/** Turns an internal series into the public form: plain array, null where there is no value. */
function publicSeries(series, n) {
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const v = series ? series[i] : NaN;
    out[i] = Number.isFinite(v) ? v : null;
  }
  return out;
}

function makeEntry(def) {
  const { run, ...entry } = def;
  entry.fills = entry.fills ?? [];
  /** calc(bars, params) -> { values: {plotKey: (number|null)[]}, offsets: {plotKey: bar shift} } */
  entry.calc = (bars, params) => {
    const c = columns(bars);
    const result = run(c, normalizeParams(entry, params));
    const values = {};
    const offsets = {};
    for (const p of entry.plots) {
      values[p.key] = publicSeries(result.values[p.key], c.n);
      offsets[p.key] = result.offsets?.[p.key] ?? 0;
    }
    return { values, offsets };
  };
  return entry;
}

/** Ordered catalogue; the order is the order of the picker. */
export const INDICATORS = DEFINITIONS.map(makeEntry);

export function getIndicator(id) {
  return INDICATORS.find((entry) => entry.id === id) ?? null;
}

/** Computes one indicator by id; throws on an unknown id. */
export function compute(id, bars, params) {
  const entry = getIndicator(id);
  if (!entry) throw new Error(`Indikator tidak dikenal: ${id}`);
  return entry.calc(bars, params);
}
