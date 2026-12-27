/**
 * Backtest engine. Entry decisions come from strategy.mjs, the same code the
 * bot runs. Pure functions only; see run.mjs for the pre-registered test.
 */

import { ATR_STOP_MULTIPLE, FOUR_HOURS, HOUR, calcATR, calcEMA, calcRSI, checkCorrelation, decide } from "../strategy.mjs";

const DAY = 24 * HOUR;

/** Attach entry signals and exit indicators to each coin's 4H bars. */
export function prepare(symbol, bars, bars1h) {
  const byTime = new Map(bars.map((b, i) => [b.time, i]));
  const closes = bars.map((b) => b.close);
  const signal = new Array(bars.length).fill(false); // signal[i]: buy at the open of bar i
  const entryMode = new Array(bars.length).fill(null);
  const atr = new Array(bars.length).fill(NaN); // atr[i]: known at the open of bar i
  const rsi3 = new Array(bars.length).fill(null); // rsi3[i], ema8[i]: known at the close of bar i
  const ema8 = new Array(bars.length).fill(NaN);
  let h = 0;
  for (let i = 50; i < bars.length; i++) {
    const now = bars[i].time;
    while (h < bars1h.length && bars1h[h].time < now) h++;
    const window = bars.slice(Math.max(0, i - 299), i);
    const d = decide({ candles4h: window, candles1h: bars1h.slice(Math.max(0, h - 30), h), now });
    signal[i] = d.action === "BUY";
    entryMode[i] = d.entryMode ?? null;
    atr[i] = calcATR(window);
    rsi3[i] = calcRSI(closes.slice(i - 3, i + 1), 3);
    ema8[i] = calcEMA(closes.slice(Math.max(0, i - 298), i + 1), 8);
  }
  return { symbol, bars, byTime, signal, entryMode, atr, rsi3, ema8 };
}

/** Exit rules, judged at the close of bar i. */
const EXITS = {
  rsiUp: (c, i) => c.rsi3[i - 1] <= 50 && c.rsi3[i] > 50,
  rsiAny: (c, i) => c.rsi3[i - 1] <= 50 !== c.rsi3[i] <= 50,
  ema8: (c, i) => c.bars[i].close < c.ema8[i],
};

/**
 * Trade `coins` (in watchlist order) from `from` up to `to`.
 * One position per coin, equal dollar size (the $50 cap always binds).
 * Signals fill at the next bar's open. Stops fill at the stop, or at the open if it gapped below.
 */
export function simulate({ coins, variant, fee, from, to, signals }) {
  const exitRule = EXITS[variant.exit];
  const daily = coins.map(() => new Map());
  const state = coins.map(() => null);
  const trades = [];
  const book = (k, t, r) => {
    const day = Math.floor(t / DAY);
    daily[k].set(day, (daily[k].get(day) ?? 0) + r);
  };
  const close = (k, t, price) => {
    const p = state[k];
    book(k, t, (price - p.mark) / p.entry - (fee * price) / p.entry);
    trades.push({ symbol: coins[k].symbol, opened: p.t, closed: t, net: price / p.entry - 1 - fee * (1 + price / p.entry), gross: price / p.entry - 1, mode: p.mode });
    state[k] = null;
  };

  for (let t = from; t < to; t += FOUR_HOURS) {
    const boughtThisRun = [];
    coins.forEach((c, k) => {
      const i = c.byTime.get(t);
      if (i === undefined || i < 51) return;
      const bar = c.bars[i];
      book(k, t, 0);
      const heldAtDecision = state[k] !== null;
      if (state[k]?.exitNext) close(k, t, bar.open);
      const wants = (signals?.[k] ?? c.signal)[i];
      if (!heldAtDecision && wants && checkCorrelation(c.symbol, boughtThisRun).pass) {
        boughtThisRun.push(c.symbol);
        const stop = variant.stopPct ? bar.open * (1 - variant.stopPct) : bar.open - ATR_STOP_MULTIPLE * c.atr[i];
        state[k] = { entry: bar.open, mark: bar.open, stop, t, mode: c.entryMode[i] };
        book(k, t, -fee);
      }
      const p = state[k];
      if (!p) return;
      if (bar.low <= p.stop) return close(k, t, Math.min(bar.open, p.stop));
      book(k, t, (bar.close - p.mark) / p.entry);
      p.mark = bar.close;
      p.exitNext = exitRule(c, i);
      p.last = t;
    });
  }
  state.forEach((p, k) => p && close(k, p.last, p.mark));
  return { trades, returns: portfolio(daily) };
}

/** Average the coins trading each day, so late listings do not distort history. */
function portfolio(daily) {
  const days = new Map();
  for (const m of daily) for (const [d, r] of m) {
    const x = days.get(d) ?? [0, 0];
    days.set(d, [x[0] + r, x[1] + 1]);
  }
  return [...days.entries()].sort((a, b) => a[0] - b[0]).map(([, [sum, n]]) => sum / n);
}

export function buyAndHold({ coins, from, to }) {
  const daily = coins.map((c) => {
    const m = new Map();
    let prev = null;
    for (let i = 51; i < c.bars.length; i++) {
      const b = c.bars[i];
      if (b.time < from || b.time >= to) continue;
      const day = Math.floor(b.time / DAY);
      m.set(day, (m.get(day) ?? 0) + (b.close / (prev ?? b.open) - 1));
      prev = b.close;
    }
    return m;
  });
  return portfolio(daily);
}

export function sharpe(r) {
  if (r.length < 2) return 0;
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / r.length);
  return sd > 0 ? (mean / sd) * Math.sqrt(365) : 0;
}

export function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Luck test. Slide every coin's entry signals by the same random number of whole
 * days, keep everything else, and record the best Sharpe across all variants.
 * The strategy must beat what its own entries earn at the wrong times.
 */
export function luckBar({ coins, variants, fee, from, to, draws, seed }) {
  const random = rng(seed);
  const spans = coins.map((c) => {
    const idx = c.bars.flatMap((b, i) => (i >= 51 && b.time >= from && b.time < to ? [i] : []));
    return { start: idx[0], n: idx.length };
  });
  const longest = Math.max(...spans.map((s) => s.n));
  const best = [];
  for (let d = 0; d < draws; d++) {
    const shift = 6 * (30 + Math.floor(random() * (longest / 6 - 60)));
    const signals = coins.map((c, k) => {
      const { start, n } = spans[k];
      const s = new Array(c.bars.length).fill(false);
      for (let j = 0; j < n; j++) if (c.signal[start + j]) s[start + ((j + shift) % n)] = true;
      return s;
    });
    best.push(Math.max(...variants.map((v) => sharpe(simulate({ coins, variant: v, fee, from, to, signals }).returns))));
  }
  best.sort((a, b) => a - b);
  return { bar: best[Math.ceil(draws * 0.95) - 1], best };
}
