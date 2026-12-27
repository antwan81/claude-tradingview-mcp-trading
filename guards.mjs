/**
 * Order guards. Every one fails closed: if a check cannot be completed,
 * the answer is "do not trade".
 */

import crypto from "crypto";

const EXPOSURE_MAX_HOLDING_USD = 80; // block if the coin is already worth > $80
const EXPOSURE_MAX_VS_USDC_PCT = 50; // block if the holding is > 50% of USDC balance

/** Same coin + same 4H candle = same ID, so a retry cannot become a second order. */
export function clientOrderId(symbol, candleTime) {
  const h = crypto.createHash("sha256").update(`${symbol}:${candleTime}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Spot buys only. There is deliberately no `side` parameter. */
export function buildBuyOrder({ decision, symbol, sizeUSD }) {
  if (decision.action !== "BUY" || decision.direction !== "LONG") {
    throw new Error(`Refusing order: signal is ${decision.action}, not BUY`);
  }
  if (!(sizeUSD >= 1)) throw new Error(`Refusing order: size $${sizeUSD} is below $1`);
  return {
    client_order_id: clientOrderId(symbol, decision.candleTime),
    product_id: symbol.replace("USDT", "-USDC"), // SOLUSDT → SOL-USDC
    side: "BUY",
    order_configuration: { market_market_ioc: { quote_size: sizeUSD.toFixed(2) } },
  };
}

/**
 * No live order may leave without a stop attached. Nothing builds one yet
 * (PRD Phase 3), so today this refuses every live order. That is intended.
 */
export function assertExitAttached(order) {
  const stop = parseFloat(order?.attached_order_configuration?.trigger_bracket_gtc?.stop_trigger_price);
  if (!(stop > 0)) {
    throw new Error("Refusing live order: no stop attached. Live trading stays off until exits are built.");
  }
}

/** Claude can veto a trade, never force one. Anything but a clear yes is a veto. */
export function parseRegimeVerdict(text) {
  try {
    const json = JSON.parse(text.match(/\{[\s\S]*\}/)[0]);
    if (typeof json.approved !== "boolean") throw new Error("no approved field");
    return { approved: json.approved, reason: String(json.reason ?? "no reason given") };
  } catch (err) {
    return { approved: false, reason: `Unreadable regime answer (${err.message}) — blocking` };
  }
}

/** Blocks adding to a coin that is already a large holding. */
export function checkExposure({ accounts, symbol, price }) {
  const fail = (reason) => ({ pass: false, reason, usdcBalance: 0, holdingValue: 0 });
  if (!Array.isArray(accounts) || accounts.length === 0) return fail("Coinbase returned no accounts");
  if (!(price > 0)) return fail("No valid price");

  const balance = (currency) => {
    const acct = accounts.find((a) => a.currency === currency);
    return acct ? parseFloat(acct.available_balance?.value) : 0;
  };
  const usdcBalance = balance("USDC");
  const held = balance(symbol.replace("USDT", ""));
  if (!Number.isFinite(usdcBalance) || !Number.isFinite(held)) return fail("Unreadable Coinbase balance");

  const holdingValue = held * price;
  const out = { usdcBalance, holdingValue };
  if (usdcBalance < 1) return { pass: false, reason: "No USDC available", ...out };
  if (holdingValue >= EXPOSURE_MAX_HOLDING_USD) {
    return { pass: false, reason: `Already hold $${holdingValue.toFixed(2)} (limit $${EXPOSURE_MAX_HOLDING_USD})`, ...out };
  }
  if ((holdingValue / usdcBalance) * 100 >= EXPOSURE_MAX_VS_USDC_PCT) {
    return { pass: false, reason: `Holding is over ${EXPOSURE_MAX_VS_USDC_PCT}% of USDC balance`, ...out };
  }
  return { pass: true, reason: "Exposure within limits", ...out };
}
