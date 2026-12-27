/**
 * Strategy decisions, shared by bot.js (live/paper) and backtest/ (history).
 *
 * Everything here is pure: no network, no files, no clock. The caller passes
 * `now`, so the backtest exercises exactly the code the bot runs.
 */

export const HOUR = 3_600_000;
export const FOUR_HOURS = 4 * HOUR;

// How much history each decision sees. OKX returns at most 300 candles per call.
export const LOOKBACK_4H = 299;
export const LOOKBACK_1H = 20;

export const ATR_STOP_MULTIPLE = 1.5;
export const RISK_PER_TRADE = 0.01;

// ─── Indicators ──────────────────────────────────────────────────────────────

export function calcEMA(closes, period) {
  const multiplier = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * multiplier + ema * (1 - multiplier);
  }
  return ema;
}

export function calcRSI(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let gains = 0,
    losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// VWAP — session-based, resets at midnight UTC
export function calcVWAP(candles, now) {
  const midnightUTC = new Date(now).setUTCHours(0, 0, 0, 0);
  let sessionCandles = candles.filter((c) => c.time >= midnightUTC);
  if (sessionCandles.length === 0) sessionCandles = candles.slice(-6); // fallback: last 6 candles
  const cumTPV = sessionCandles.reduce(
    (sum, c) => sum + ((c.high + c.low + c.close) / 3) * c.volume,
    0,
  );
  const cumVol = sessionCandles.reduce((sum, c) => sum + c.volume, 0);
  return cumVol === 0 ? null : cumTPV / cumVol;
}

export function calcATR(candles, period = 14) {
  const trs = candles.slice(-period - 1).map((c, i, arr) => {
    if (i === 0) return c.high - c.low;
    const prevClose = arr[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
  return trs.reduce((a, b) => a + b, 0) / trs.length;
}

// ─── Candle hygiene ──────────────────────────────────────────────────────────

/** Drop the candle that is still forming. */
export function closedCandles(candles, intervalMs, now) {
  return candles.filter((c) => c.time + intervalMs <= now);
}

// ─── Filters ─────────────────────────────────────────────────────────────────

export function checkVolume(candles) {
  const volumes = candles.slice(-21, -1).map((c) => c.volume);
  const avgVol = volumes.reduce((a, b) => a + b, 0) / volumes.length;
  const currentVol = candles[candles.length - 1].volume;
  const ratio = currentVol / avgVol;
  return { pass: ratio >= 0.45, currentVol, avgVol, ratio };
}

/** 01:00–05:59 UTC is blocked unless RSI(3) is above 80 or below 20. */
export function checkTradingHours(rsi3, now) {
  const hourUTC = new Date(now).getUTCHours();
  const inLowLiqWindow = hourUTC >= 1 && hourUTC < 6;
  if (!inLowLiqWindow) return { pass: true, override: false, hourUTC };
  const strongSignal = rsi3 > 80 || rsi3 < 20;
  return { pass: strongSignal, override: strongSignal, hourUTC };
}

/** 1H trend direction: "BULLISH", "BEARISH" or "NEUTRAL". */
export function hourlyBias(candles1h, now) {
  const closes = candles1h.map((c) => c.close);
  const price = closes[closes.length - 1];
  const ema8 = calcEMA(closes, 8);
  const vwap = calcVWAP(candles1h, now);
  if (vwap === null) return "NEUTRAL";
  if (price > ema8 && price > vwap) return "BULLISH";
  if (price < ema8 && price < vwap) return "BEARISH";
  return "NEUTRAL";
}

const CORRELATED_GROUPS = [
  ["BTCUSDT", "ETHUSDT"], // BTC/ETH — tightly correlated
  ["SOLUSDT", "SUIUSDT", "AVAXUSDT"], // L1 alts — moderately correlated
];

export function checkCorrelation(symbol, executedSymbols) {
  for (const group of CORRELATED_GROUPS) {
    if (!group.includes(symbol)) continue;
    const alreadyTraded = executedSymbols.find((s) => group.includes(s));
    if (alreadyTraded) {
      return { pass: false, reason: `Already traded correlated asset ${alreadyTraded} this run` };
    }
  }
  return { pass: true };
}

// ─── Entry rules ─────────────────────────────────────────────────────────────

const cond = (label, required, actual, pass) => ({ label, required, actual, pass });
const allPass = (results) => results.every((r) => r.pass);

function vwapDistance(price, vwap) {
  const dist = Math.abs((price - vwap) / vwap) * 100;
  return cond("Price within 1.5% of VWAP (not overextended)", "< 1.5%", `${dist.toFixed(2)}%`, dist < 1.5);
}

/** Snap-back entry: a sharp RSI(3) pullback against the trend. */
export function snapBackCheck({ price, ema8, vwap, rsi3 }) {
  if (price > vwap && price > ema8) {
    const results = [
      cond("RSI(3) below 30 (snap-back setup in uptrend)", "< 30", rsi3.toFixed(2), rsi3 < 30),
      vwapDistance(price, vwap),
    ];
    return { direction: "LONG", results, allPass: allPass(results) };
  }
  if (price < vwap && price < ema8) {
    const results = [
      cond("RSI(3) above 70 (reversal setup in downtrend)", "> 70", rsi3.toFixed(2), rsi3 > 70),
      vwapDistance(price, vwap),
    ];
    return { direction: "SHORT", results, allPass: allPass(results) };
  }
  return {
    direction: null,
    results: [cond("Market bias", "Bullish or bearish", "Neutral", false)],
    allPass: false,
  };
}

/** Trend entry: EMA(8)/EMA(21) aligned with price, RSI(3) in the momentum zone. */
export function trendCheck({ price, ema8, ema21, vwap, rsi3 }) {
  if (price > vwap && price > ema8 && ema8 > ema21) {
    const results = [
      cond("RSI(3) in momentum zone 40–65 (not overbought)", "40–65", rsi3.toFixed(2), rsi3 >= 40 && rsi3 <= 65),
      vwapDistance(price, vwap),
    ];
    return { direction: "LONG", results, allPass: allPass(results) };
  }
  if (price < vwap && price < ema8 && ema8 < ema21) {
    const results = [
      cond("RSI(3) in momentum zone 35–60 (not oversold)", "35–60", rsi3.toFixed(2), rsi3 >= 35 && rsi3 <= 60),
      vwapDistance(price, vwap),
    ];
    return { direction: "SHORT", results, allPass: allPass(results) };
  }
  return {
    direction: null,
    results: [cond("Trend alignment", "EMA(8)/EMA(21)/price aligned", "Not aligned", false)],
    allPass: false,
  };
}

// ─── The decision ────────────────────────────────────────────────────────────

/**
 * Decide what to do for one coin at time `now`.
 *
 * action:
 *   "SKIP"         a filter or data check stopped it before the entry rules
 *   "NONE"         entry rules checked, not met
 *   "BUY"          long entry
 *   "SHORT_SIGNAL" short entry. Spot cannot short, so this must never become an order.
 *
 * Only closed candles count, and only in the first hour after a 4H close. All
 * inputs are frozen for that hour, so repeated runs reach the same answer.
 */
export function decide({ candles4h, candles1h, now }) {
  const skip = (reason, extra = {}) => ({ action: "SKIP", reason, conditions: [], ...extra });

  const lastClose = Math.floor(now / FOUR_HOURS) * FOUR_HOURS;
  if (now - lastClose >= HOUR) return skip("Waiting for the next 4H candle to close");

  const c4 = closedCandles(candles4h, FOUR_HOURS, now).slice(-LOOKBACK_4H);
  const c1 = closedCandles(candles1h, HOUR, now).slice(-LOOKBACK_1H);
  if (c4.length < 50 || c1.length < LOOKBACK_1H) return skip("Not enough candle history");

  const candleTime = c4[c4.length - 1].time;
  if (candleTime + FOUR_HOURS !== lastClose || c1[c1.length - 1].time + HOUR !== lastClose) {
    return skip("Market data is stale: latest closed candle is missing");
  }

  const closes = c4.map((c) => c.close);
  const price = closes[closes.length - 1];
  const indicators = {
    ema8: calcEMA(closes, 8),
    ema21: calcEMA(closes, 21),
    vwap: calcVWAP(c4, now),
    rsi3: calcRSI(closes, 3),
  };
  const atr = calcATR(c4);
  const base = { candleTime, price, indicators, atr };
  if (![price, atr, ...Object.values(indicators)].every((v) => Number.isFinite(v) && v >= 0)) {
    return skip("Indicators could not be calculated", base);
  }

  const hours = checkTradingHours(indicators.rsi3, now);
  if (!hours.pass) return skip(`Low-liquidity window (${hours.hourUTC}:00 UTC)`, base);

  const volume = checkVolume(c4);
  if (!volume.pass) {
    return skip(`Volume too low (${(volume.ratio * 100).toFixed(0)}% of 20-candle average)`, base);
  }

  const inputs = { price, ...indicators };
  const snapBack = snapBackCheck(inputs);
  const bias1h = hourlyBias(c1, now);
  const bias4h = { LONG: "BULLISH", SHORT: "BEARISH" }[snapBack.direction] ?? "NEUTRAL";
  if (bias1h === "NEUTRAL" || bias1h !== bias4h) {
    return skip(`1H bias (${bias1h}) not aligned with 4H bias (${bias4h})`, base);
  }

  const trend = trendCheck(inputs);
  const hit = snapBack.allPass ? snapBack : trend.allPass ? trend : null;
  if (!hit) return { action: "NONE", conditions: snapBack.results, bias1h, ...base };
  return {
    action: hit.direction === "LONG" ? "BUY" : "SHORT_SIGNAL",
    entryMode: hit === snapBack ? "SNAP-BACK" : "TREND",
    direction: hit.direction,
    conditions: hit.results,
    bias1h,
    ...base,
  };
}

// ─── Position size ───────────────────────────────────────────────────────────

/** Dollar size that loses RISK_PER_TRADE of equity if the ATR stop is hit. */
export function positionSizeUSD({ price, atr, equity, maxTradeUSD, availableUSD = Infinity }) {
  const stopFraction = (atr * ATR_STOP_MULTIPLE) / price;
  const size = Math.min((equity * RISK_PER_TRADE) / stopFraction, maxTradeUSD, availableUSD);
  return Number.isFinite(size) && size > 0 ? size : 0;
}
