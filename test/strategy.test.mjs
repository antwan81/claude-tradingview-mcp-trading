import test from "node:test";
import assert from "node:assert/strict";
import { decide, positionSizeUSD, HOUR, FOUR_HOURS } from "../strategy.mjs";
import { assertExitAttached, buildBuyOrder, checkExposure, clientOrderId, parseRegimeVerdict } from "../guards.mjs";
import { market, NOW, LAST_CLOSE } from "./helpers.mjs";

test("signals: long, short and none", () => {
  assert.equal(decide(market("buy")).action, "BUY");
  assert.equal(decide(market("short")).action, "SHORT_SIGNAL");
  assert.notEqual(decide(market("flat")).action, "BUY");
});

test("decisions ignore the future and the forming candle", () => {
  const m = market("buy");
  const later = [{ time: LAST_CLOSE, open: 1, high: 999, low: 1, close: 999, volume: 9e9 }];
  assert.deepEqual(decide({ ...m, candles4h: [...m.candles4h, ...later], candles1h: [...m.candles1h, ...later] }), decide(m));
});

test("only the first hour after a 4H close can trade", () => {
  assert.equal(decide({ ...market("buy"), now: LAST_CLOSE }).action, "BUY");
  assert.equal(decide({ ...market("buy"), now: LAST_CLOSE + HOUR }).action, "SKIP");
});

test("stale, short or broken data blocks", () => {
  const m = market("buy");
  assert.match(decide({ ...m, candles4h: m.candles4h.slice(0, -1) }).reason, /stale/);
  assert.match(decide({ ...m, candles1h: m.candles1h.slice(0, -1) }).reason, /stale/);
  assert.equal(decide({ ...m, candles4h: m.candles4h.slice(-10) }).action, "SKIP");
  assert.equal(decide({ ...m, candles4h: m.candles4h.map((c) => ({ ...c, close: NaN })) }).action, "SKIP");
  assert.equal(decide({ ...m, now: NOW + FOUR_HOURS }).action, "SKIP");
});

test("thin volume and the low-liquidity window block", () => {
  const m = market("buy");
  const thin = m.candles4h.map((c, i, a) => (i === a.length - 1 ? { ...c, volume: 44 } : c));
  assert.match(decide({ ...m, candles4h: thin }).reason, /Volume too low/);
  const shift = (cs) => cs.map((c) => ({ ...c, time: c.time - 2 * FOUR_HOURS }));
  assert.match(decide({ candles4h: shift(m.candles4h), candles1h: shift(m.candles1h), now: LAST_CLOSE - 2 * FOUR_HOURS }).reason, /Low-liquidity/);
});

test("size loses 1% of equity at the ATR stop, whatever the coin price", () => {
  const args = { equity: 1000, maxTradeUSD: 1e9 };
  assert.ok(Math.abs(positionSizeUSD({ price: 76000, atr: 1000, ...args }) - 506.67) < 0.01);
  assert.ok(Math.abs(positionSizeUSD({ price: 0.1, atr: 0.003, ...args }) - 222.22) < 0.01);
  assert.equal(positionSizeUSD({ price: 100, atr: 1, equity: 1000, maxTradeUSD: 50 }), 50);
  assert.equal(positionSizeUSD({ price: 100, atr: 1, equity: 1000, maxTradeUSD: 50, availableUSD: 12 }), 12);
  assert.equal(positionSizeUSD({ price: 100, atr: NaN, equity: 1000, maxTradeUSD: 50 }), 0);
});

test("orders: only for BUY decisions, with a stable ID per candle", () => {
  const buy = decide(market("buy"));
  const order = buildBuyOrder({ decision: buy, symbol: "SOLUSDT", sizeUSD: 50 });
  assert.equal(order.side, "BUY");
  assert.equal(order.product_id, "SOL-USDC");
  assert.equal(order.client_order_id, clientOrderId("SOLUSDT", buy.candleTime));
  assert.notEqual(order.client_order_id, clientOrderId("SOLUSDT", buy.candleTime + FOUR_HOURS));
  assert.throws(() => buildBuyOrder({ decision: decide(market("short")), symbol: "SOLUSDT", sizeUSD: 50 }), /Refusing/);
  assert.throws(() => buildBuyOrder({ decision: buy, symbol: "SOLUSDT", sizeUSD: 0 }), /Refusing/);
  assert.throws(() => assertExitAttached(order), /no stop attached/);
  assertExitAttached({ ...order, attached_order_configuration: { trigger_bracket_gtc: { limit_price: "110", stop_trigger_price: "95" } } });
});

test("regime: only an explicit true approves", () => {
  assert.equal(parseRegimeVerdict('ok {"approved": true, "reason": "x"}').approved, true);
  for (const bad of ['{"approved": false}', '{"approved": "true"}', "{}", "approve", ""]) {
    assert.equal(parseRegimeVerdict(bad).approved, false, bad);
  }
});

test("exposure: blocks on bad data, no cash or a large holding", () => {
  const acct = (currency, value) => ({ currency, available_balance: { value } });
  const run = (accounts) => checkExposure({ accounts, symbol: "SOLUSDT", price: 60 }).pass;
  assert.equal(run([acct("USDC", "500")]), true);
  assert.equal(run([acct("USDC", "500"), acct("SOL", "1")]), true);
  assert.equal(run([acct("USDC", "500"), acct("SOL", "1.69")]), false);
  assert.equal(run([acct("USDC", "100"), acct("SOL", "1")]), false);
  assert.equal(run([acct("USDC", "0")]), false);
  assert.equal(run([acct("USDC", "oops")]), false);
  assert.equal(run([]), false);
  assert.equal(run(undefined), false);
});
