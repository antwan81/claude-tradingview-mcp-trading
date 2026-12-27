// The judge must be able to say both no (noise) and yes (a planted edge).
import test from "node:test";
import assert from "node:assert/strict";
import { luckBar, rng, sharpe, simulate, buyAndHold } from "../backtest/engine.mjs";
import { FOUR_HOURS } from "../strategy.mjs";

const VARIANTS = [{ id: "a", exit: "rsiUp" }, { id: "b", exit: "ema8" }];

function fakeCoin(seed, edge, n = 2500) {
  const random = rng(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const signal = Array.from({ length: n }, (_, i) => i > 51 && random() < 0.08);
  let price = 100, boost = 0;
  const bars = [];
  for (let i = 0; i < n; i++) {
    if (signal[i]) boost = 3; // the edge: price drifts up for 3 bars after a signal
    const open = price;
    price *= 1 + 0.0002 + 0.012 * gauss() + (boost-- > 0 ? edge : 0);
    bars.push({ time: i * FOUR_HOURS, open, close: price, high: Math.max(open, price) * 1.003, low: Math.min(open, price) * 0.997, volume: 1 });
  }
  const closes = bars.map((b) => b.close);
  const ema8 = [];
  closes.forEach((c, i) => ema8.push(i ? (c * 2) / 9 + (ema8[i - 1] * 7) / 9 : c));
  const rsi3 = closes.map((_, i) => {
    if (i < 3) return 50;
    let up = 0, down = 0;
    for (let j = i - 2; j <= i; j++) { const d = closes[j] - closes[j - 1]; d > 0 ? (up += d) : (down -= d); }
    return (100 * up) / (up + down);
  });
  return { symbol: `F${seed}`, bars, byTime: new Map(bars.map((b, i) => [b.time, i])), signal, entryMode: [], atr: closes.map((c) => c * 0.015), rsi3, ema8 };
}

function passes(seed, edge) {
  const w = { coins: [fakeCoin(seed, edge), fakeCoin(seed + 5000, edge)], from: 0, to: 2500 * FOUR_HOURS, fee: 0.001 };
  const { bar } = luckBar({ ...w, variants: VARIANTS, draws: 100, seed: 1 });
  return VARIANTS.some((variant) => sharpe(simulate({ ...w, variant }).returns) > bar);
}

test("judge: rarely fooled by noise", () => {
  const fooled = Array.from({ length: 60 }, (_, i) => passes(i + 1, 0)).filter(Boolean).length;
  assert.ok(fooled <= 8, `fooled ${fooled}/60 times`); // expect ~3
});

test("judge: finds a real planted edge", () => {
  const found = Array.from({ length: 20 }, (_, i) => passes(i + 1, 0.005)).filter(Boolean).length;
  assert.ok(found >= 16, `found ${found}/20`);
});

function oneTrade(bars, { variant = VARIANTS[0], rsi = [], fee = 0.001 } = {}) {
  const pad = Array.from({ length: 52 }, () => ({ open: 100, high: 100, low: 100, close: 100 }));
  const all = [...pad, ...bars].map((b, i) => ({ ...b, time: i * FOUR_HOURS }));
  const c = {
    symbol: "X", bars: all, byTime: new Map(all.map((b, i) => [b.time, i])), entryMode: [], atr: all.map(() => 2),
    signal: all.map((_, i) => i === 52), rsi3: [...pad.map(() => 40), ...rsi], ema8: all.map(() => 0),
  };
  const w = { coins: [c], from: 0, to: all.length * FOUR_HOURS };
  return { ...simulate({ ...w, variant, fee }), hold: buyAndHold(w) };
}
const bar = (open, high, low, close) => ({ open, high, low, close });

test("engine: fills, fees and stops are exact", () => {
  // RSI crosses above 50 on the first bar's close, so it sells at the next open.
  const win = oneTrade([bar(100, 106, 99, 105), bar(104, 104, 104, 104)], { rsi: [60, 60] });
  assert.equal(win.trades.length, 1);
  assert.ok(Math.abs(win.trades[0].net - (0.04 - 0.001 - 0.00104)) < 1e-12);
  assert.ok(Math.abs(win.returns.reduce((a, b) => a + b, 0) - win.trades[0].net) < 1e-12); // daily P&L ties to trades
  // Stop is 1.5 x ATR(2) = 97. Touched inside the bar: filled at 97. Gapped through: filled at the open.
  assert.ok(Math.abs(oneTrade([bar(100, 101, 96, 100)], { rsi: [40] }).trades[0].gross + 0.03) < 1e-12);
  assert.ok(Math.abs(oneTrade([bar(100, 101, 99, 100), bar(90, 91, 89, 90)], { rsi: [40, 40] }).trades[0].gross + 0.1) < 1e-12);
});
