import { FOUR_HOURS, HOUR } from "../strategy.mjs";

/** 12:10 UTC: ten minutes after a 4H close, outside the low-liquidity window. */
export const NOW = Date.UTC(2026, 11, 21, 12, 10);
export const LAST_CLOSE = Date.UTC(2026, 11, 21, 12);

/** Candles ending at LAST_CLOSE whose final closes trigger the wanted signal. */
export function series(kind, stepMs, n = 299) {
  const tail = {
    buy: [100, 100.1, 100.0, 100.05], // trend long: RSI(3) = 60, above both EMAs
    short: [100, 100.05, 100.1, 100.15], // snap-back short: RSI(3) = 100, below EMA(8)
    flat: [100, 100, 100, 100],
  }[kind];
  const before = { buy: 98.5, short: 101.5, flat: 100 }[kind];
  const wick = { buy: [0.1, 1], short: [1, 0.1], flat: [0.5, 0.5] }[kind];
  return Array.from({ length: n }, (_, i) => {
    const close = i >= n - 4 ? tail[i - (n - 4)] : before;
    return {
      time: LAST_CLOSE - (n - i) * stepMs,
      open: close, high: close + wick[0], low: close - wick[1], close, volume: 100,
    };
  });
}

export const market = (kind) => ({
  candles4h: series(kind, FOUR_HOURS),
  candles1h: series(kind, HOUR, 30),
  now: NOW,
});
