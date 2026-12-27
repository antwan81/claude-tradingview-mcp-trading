/**
 * Claude + TradingView MCP — Automated Trading Bot
 *
 * Cloud mode: runs on Railway on a schedule. Pulls candle data direct from
 * Binance (free, no auth), calculates all indicators, runs safety check,
 * executes via BitGet if everything lines up.
 *
 * Local mode: run manually — node bot.js
 * Cloud mode: deploy to Railway, set env vars, Railway triggers on cron schedule
 */

import "dotenv/config";
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "fs";
import crypto from "crypto";
import { execSync } from "child_process";
import Anthropic from "@anthropic-ai/sdk";
import { decide, checkCorrelation, positionSizeUSD } from "./strategy.mjs";
import { assertExitAttached, buildBuyOrder, checkExposure, parseRegimeVerdict } from "./guards.mjs";

// ─── Telegram Alerts ─────────────────────────────────────────────────────────

async function sendTelegram(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: message, parse_mode: "Markdown" }),
    });
  } catch (err) {
    console.log(`⚠️  Telegram alert failed: ${err.message}`);
  }
}

// ─── Onboarding ───────────────────────────────────────────────────────────────

function checkOnboarding() {
  const required = ["BITGET_API_KEY", "BITGET_SECRET_KEY", "BITGET_PASSPHRASE"];
  const missing = required.filter((k) => !process.env[k]);

  if (!existsSync(".env")) {
    console.log(
      "\n⚠️  No .env file found — opening it for you to fill in...\n",
    );
    writeFileSync(
      ".env",
      [
        "# BitGet credentials",
        "BITGET_API_KEY=",
        "BITGET_SECRET_KEY=",
        "BITGET_PASSPHRASE=",
        "",
        "# Trading config",
        "PORTFOLIO_VALUE_USD=1000",
        "MAX_TRADE_SIZE_USD=100",
        "MAX_TRADES_PER_DAY=3",
        "PAPER_TRADING=true",
        "SYMBOL=BTCUSDT",
        "TIMEFRAME=4H",
      ].join("\n") + "\n",
    );
    try {
      execSync("open .env");
    } catch {}
    console.log(
      "Fill in your BitGet credentials in .env then re-run: node bot.js\n",
    );
    process.exit(0);
  }

  if (missing.length > 0) {
    console.log(`\n⚠️  Missing credentials in .env: ${missing.join(", ")}`);
    console.log("Opening .env for you now...\n");
    try {
      execSync("open .env");
    } catch {}
    console.log("Add the missing values then re-run: node bot.js\n");
    process.exit(0);
  }

  // Always print the CSV location so users know where to find their trade log
  const csvPath = new URL("trades.csv", import.meta.url).pathname;
  console.log(`\n📄 Trade log: ${csvPath}`);
  console.log(
    `   Open in Google Sheets or Excel any time — or tell Claude to move it:\n` +
      `   "Move my trades.csv to ~/Desktop" or "Move it to my Documents folder"\n`,
  );
}

// ─── Config ────────────────────────────────────────────────────────────────

const CONFIG = {
  symbol: process.env.SYMBOL || "BTCUSDT",
  timeframe: process.env.TIMEFRAME || "4H",
  portfolioValue: parseFloat(process.env.PORTFOLIO_VALUE_USD || "1000"),
  maxTradeSizeUSD: parseFloat(process.env.MAX_TRADE_SIZE_USD || "100"),
  maxTradesPerDay: parseInt(process.env.MAX_TRADES_PER_DAY || "3"),
  paperTrading: process.env.PAPER_TRADING !== "false",
  tradeMode: process.env.TRADE_MODE || "spot",
  bitget: {
    apiKey: process.env.BITGET_API_KEY,
    secretKey: process.env.BITGET_SECRET_KEY,
    passphrase: process.env.BITGET_PASSPHRASE,
    baseUrl: process.env.BITGET_BASE_URL || "https://api.bitget.com",
  },
};

const LOG_FILE = "safety-check-log.json";

// ─── Logging ────────────────────────────────────────────────────────────────

function loadLog() {
  if (!existsSync(LOG_FILE)) return { trades: [] };
  return JSON.parse(readFileSync(LOG_FILE, "utf8"));
}

function saveLog(log) {
  writeFileSync(LOG_FILE, JSON.stringify(log, null, 2));
}

function countTodaysTrades(log) {
  const today = new Date().toISOString().slice(0, 10);
  return log.trades.filter(
    (t) => t.timestamp.startsWith(today) && t.orderPlaced,
  ).length;
}

// ─── Market Data (Binance public API — free, no auth) ───────────────────────

async function fetchCandles(symbol, interval, limit = 100) {
  // OKX interval mapping (primary — no geo-blocking)
  const okxIntervalMap = {
    "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m",
    "1H": "1H", "4H": "4H", "1D": "1D", "1W": "1W",
  };
  // Binance fallback mapping
  const binanceIntervalMap = {
    "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m",
    "1H": "1h", "4H": "4h", "1D": "1d", "1W": "1w",
  };

  // Convert BTCUSDT → BTC-USDT for OKX
  const okxSymbol = symbol.replace("USDT", "-USDT");

  // Try OKX first
  try {
    const okxInterval = okxIntervalMap[interval] || "1H";
    const url = `https://www.okx.com/api/v5/market/candles?instId=${okxSymbol}&bar=${okxInterval}&limit=${limit}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`OKX API error: ${res.status}`);
    const json = await res.json();
    if (json.code !== "0") throw new Error(`OKX error: ${json.msg}`);
    // OKX returns newest-first — reverse to get chronological order
    return json.data.reverse().map((k) => ({
      time: parseInt(k[0]),
      open: parseFloat(k[1]),
      high: parseFloat(k[2]),
      low: parseFloat(k[3]),
      close: parseFloat(k[4]),
      volume: parseFloat(k[5]),
    }));
  } catch (okxErr) {
    // Fallback to Binance
    const binanceInterval = binanceIntervalMap[interval] || "1m";
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${binanceInterval}&limit=${limit}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Binance API error: ${res.status}`);
    const data = await res.json();
    return data.map((k) => ({
      time: k[0],
      open: parseFloat(k[1]),
      high: parseFloat(k[2]),
      low: parseFloat(k[3]),
      close: parseFloat(k[4]),
      volume: parseFloat(k[5]),
    }));
  }
}

// ─── Improvement 1: Claude Regime Filter ─────────────────────────────────────

async function checkMarketRegime(symbol, price, rsi3, ema8, vwap) {
  if (!process.env.ANTHROPIC_API_KEY) return { approved: false, reason: "No ANTHROPIC_API_KEY — regime check cannot run, blocking" };
  const client = new Anthropic();
  const prompt = `You are a risk filter for an automated crypto trading bot. Assess whether current market conditions are safe to trade.

Symbol: ${symbol}
Current price: $${price}
RSI(3): ${rsi3.toFixed(2)}
EMA(8): $${ema8.toFixed(2)}
VWAP: $${vwap.toFixed(2)}
Time (UTC): ${new Date().toUTCString()}

Answer in JSON only: { "approved": true/false, "reason": "one sentence" }

Approve unless there is a specific high-risk condition: major scheduled macro event in the next 2 hours (Fed, CPI, NFP), extreme fear/greed divergence, or obvious black swan news. When in doubt, approve.`;

  try {
    const msg = await client.messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 100,
      messages: [{ role: "user", content: prompt }],
    });
    return parseRegimeVerdict(msg.content[0].text);
  } catch (err) {
    return { approved: false, reason: `Regime check error (${err.message}) — blocking` };
  }
}

// ─── Trade Limits ────────────────────────────────────────────────────────────

function checkTradeLimits(log) {
  const todayCount = countTodaysTrades(log);

  console.log("\n── Trade Limits ─────────────────────────────────────────\n");

  if (todayCount >= CONFIG.maxTradesPerDay) {
    console.log(
      `🚫 Max trades per day reached: ${todayCount}/${CONFIG.maxTradesPerDay}`,
    );
    return false;
  }

  console.log(
    `✅ Trades today: ${todayCount}/${CONFIG.maxTradesPerDay} — within limit`,
  );

  const tradeSize = Math.min(
    CONFIG.portfolioValue * 0.01,
    CONFIG.maxTradeSizeUSD,
  );

  if (tradeSize > CONFIG.maxTradeSizeUSD) {
    console.log(
      `🚫 Trade size $${tradeSize.toFixed(2)} exceeds max $${CONFIG.maxTradeSizeUSD}`,
    );
    return false;
  }

  console.log(
    `✅ Trade size: $${tradeSize.toFixed(2)} — within max $${CONFIG.maxTradeSizeUSD}`,
  );

  return true;
}

// ─── Coinbase Advanced Execution ─────────────────────────────────────────────

function buildCoinbaseJWT(method, path) {
  const keyName = CONFIG.bitget.apiKey; // organizations/.../apiKeys/...
  const privateKeyPem = CONFIG.bitget.secretKey.replace(/\\n/g, "\n");

  const now = Math.floor(Date.now() / 1000);
  const header = {
    alg: "ES256",
    kid: keyName,
    nonce: crypto.randomBytes(16).toString("hex"),
  };
  const payload = {
    sub: keyName,
    iss: "cdp",
    nbf: now,
    exp: now + 120,
    aud: ["retail_rest_api_proxy"],
    uri: `${method} api.coinbase.com${path}`,
  };

  const headerB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;

  const sign = crypto.createSign("SHA256");
  sign.update(signingInput);
  sign.end();
  const sigBuf = sign.sign({ key: privateKeyPem, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${sigBuf.toString("base64url")}`;
}

async function coinbaseGet(path, query = "") {
  const jwt = buildCoinbaseJWT("GET", path); // the signed path excludes the query string
  const res = await fetch(`https://api.coinbase.com${path}${query}`, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`Coinbase GET ${path} — HTTP ${res.status}`);
  return res.json();
}

async function placeCoinbaseOrder(order) {
  assertExitAttached(order);
  const path = "/api/v3/brokerage/orders";
  const jwt = buildCoinbaseJWT("POST", path);
  const body = JSON.stringify(order);

  const res = await fetch(`https://api.coinbase.com${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${jwt}`,
    },
    body,
  });

  const data = await res.json();
  if (!data.success) {
    const msg =
      data.error_response?.message || data.error || JSON.stringify(data);
    throw new Error(`Coinbase order failed: ${msg}`);
  }

  return {
    orderId: data.success_response?.order_id || "unknown",
    ...data.success_response,
  };
}

// ─── Portfolio Exposure Check ─────────────────────────────────────────────────
// Live mode only: paper trades use a pretend balance, not the real account.

async function runPortfolioExposureCheck(symbol, price) {
  try {
    const accounts = [];
    let cursor = "";
    do {
      const query = `?limit=250${cursor ? `&cursor=${cursor}` : ""}`;
      const data = await coinbaseGet("/api/v3/brokerage/accounts", query);
      accounts.push(...data.accounts);
      cursor = data.has_next ? data.cursor : "";
    } while (cursor);
    return checkExposure({ accounts, symbol, price });
  } catch (err) {
    return { pass: false, reason: `Portfolio check failed (${err.message}) — blocking`, usdcBalance: 0, holdingValue: 0 };
  }
}

// ─── Tax CSV Logging ─────────────────────────────────────────────────────────

const CSV_FILE = "trades.csv";

// Always ensure trades.csv exists with headers — open it in Excel/Sheets any time
function initCsv() {
  if (!existsSync(CSV_FILE)) {
    const funnyNote = `,,,,,,,,,,,"NOTE","Hey, if you're at this stage of the video, you must be enjoying it... perhaps you could hit subscribe now? :)"`;
    writeFileSync(CSV_FILE, CSV_HEADERS + "\n" + funnyNote + "\n");
    console.log(
      `📄 Created ${CSV_FILE} — open in Google Sheets or Excel to track trades.`,
    );
  }
}
const CSV_HEADERS = [
  "Date",
  "Time (UTC)",
  "Exchange",
  "Symbol",
  "Side",
  "Quantity",
  "Price",
  "Total USD",
  "Fee (est.)",
  "Net Amount",
  "Order ID",
  "Mode",
  "Notes",
].join(",");

function writeTradeCsv(logEntry) {
  const now = new Date(logEntry.timestamp);
  const date = now.toISOString().slice(0, 10);
  const time = now.toISOString().slice(11, 19);

  let side = "";
  let quantity = "";
  let totalUSD = "";
  let fee = "";
  let netAmount = "";
  let orderId = "";
  let mode = "";
  let notes = "";

  if (!logEntry.allPass) {
    const failed = logEntry.conditions
      .filter((c) => !c.pass)
      .map((c) => c.label)
      .join("; ");
    mode = "BLOCKED";
    orderId = "BLOCKED";
    notes = `Failed: ${failed}`;
  } else if (!logEntry.orderPlaced) {
    mode = "BLOCKED";
    orderId = "BLOCKED";
    notes = logEntry.error || "Short signal: spot cannot short, no order placed";
  } else if (logEntry.paperTrading) {
    side = "BUY";
    quantity = (logEntry.tradeSize / logEntry.price).toFixed(6);
    totalUSD = logEntry.tradeSize.toFixed(2);
    fee = (logEntry.tradeSize * 0.001).toFixed(4);
    netAmount = (logEntry.tradeSize - parseFloat(fee)).toFixed(2);
    orderId = logEntry.orderId || "";
    mode = "PAPER";
    notes = "All conditions met";
  } else {
    side = "BUY";
    quantity = (logEntry.tradeSize / logEntry.price).toFixed(6);
    totalUSD = logEntry.tradeSize.toFixed(2);
    fee = (logEntry.tradeSize * 0.001).toFixed(4);
    netAmount = (logEntry.tradeSize - parseFloat(fee)).toFixed(2);
    orderId = logEntry.orderId || "";
    mode = "LIVE";
    notes = "All conditions met";
  }

  const row = [
    date,
    time,
    "Coinbase Advanced",
    logEntry.symbol,
    side,
    quantity,
    logEntry.price.toFixed(2),
    totalUSD,
    fee,
    netAmount,
    orderId,
    mode,
    `"${notes}"`,
  ].join(",");

  if (!existsSync(CSV_FILE)) {
    writeFileSync(CSV_FILE, CSV_HEADERS + "\n");
  }

  appendFileSync(CSV_FILE, row + "\n");
  console.log(`Tax record saved → ${CSV_FILE}`);
}

// Tax summary command: node bot.js --tax-summary
function generateTaxSummary() {
  if (!existsSync(CSV_FILE)) {
    console.log("No trades.csv found — no trades have been recorded yet.");
    return;
  }

  const lines = readFileSync(CSV_FILE, "utf8").trim().split("\n");
  const rows = lines.slice(1).map((l) => l.split(","));

  const live = rows.filter((r) => r[11] === "LIVE");
  const paper = rows.filter((r) => r[11] === "PAPER");
  const blocked = rows.filter((r) => r[11] === "BLOCKED");

  const totalVolume = live.reduce((sum, r) => sum + parseFloat(r[7] || 0), 0);
  const totalFees = live.reduce((sum, r) => sum + parseFloat(r[8] || 0), 0);

  console.log("\n── Tax Summary ──────────────────────────────────────────\n");
  console.log(`  Total decisions logged : ${rows.length}`);
  console.log(`  Live trades executed   : ${live.length}`);
  console.log(`  Paper trades           : ${paper.length}`);
  console.log(`  Blocked by safety check: ${blocked.length}`);
  console.log(`  Total volume (USD)     : $${totalVolume.toFixed(2)}`);
  console.log(`  Total fees paid (est.) : $${totalFees.toFixed(4)}`);
  console.log(`\n  Full record: ${CSV_FILE}`);
  console.log("─────────────────────────────────────────────────────────\n");
}

// ─── Main ────────────────────────────────────────────────────────────────────

/** Run the guards, then place a paper or live buy. Returns a refusal reason, or null if placed. */
async function tryBuy({ symbol, decision, log, logEntry, executedThisRun }) {
  const { price, atr, indicators, entryMode } = decision;

  if (countTodaysTrades(log) >= CONFIG.maxTradesPerDay) return "Daily trade limit reached";

  const correlation = checkCorrelation(symbol, executedThisRun);
  if (!correlation.pass) return correlation.reason;

  const regime = await checkMarketRegime(symbol, price, indicators.rsi3, indicators.ema8, indicators.vwap);
  logEntry.regimeCheck = regime;
  if (!regime.approved) return `Regime veto: ${regime.reason}`;

  // Paper sizes off a pretend balance; live sizes off the USDC actually available.
  let equity = CONFIG.portfolioValue;
  let availableUSD = Infinity;
  if (!CONFIG.paperTrading) {
    const exposure = await runPortfolioExposureCheck(symbol, price);
    logEntry.exposureCheck = exposure;
    if (!exposure.pass) return exposure.reason;
    equity = availableUSD = exposure.usdcBalance;
  }
  const sizeUSD = positionSizeUSD({ price, atr, equity, availableUSD, maxTradeUSD: CONFIG.maxTradeSizeUSD });
  logEntry.tradeSize = sizeUSD;

  try {
    const order = buildBuyOrder({ decision, symbol, sizeUSD });
    if (CONFIG.paperTrading) {
      logEntry.orderId = `PAPER-${order.client_order_id}`;
    } else {
      logEntry.orderId = (await placeCoinbaseOrder(order)).orderId;
    }
  } catch (err) {
    return err.message;
  }

  logEntry.orderPlaced = true;
  executedThisRun.push(symbol);
  const label = CONFIG.paperTrading ? "📋 PAPER TRADE" : "✅ LIVE TRADE";
  console.log(`\n${label} — BUY ${symbol} $${sizeUSD.toFixed(2)} [${entryMode}] ${logEntry.orderId}`);
  await sendTelegram(
    `${label} — *${symbol}*\n` +
    `Mode: ${entryMode} | Side: BUY | Size: $${sizeUSD.toFixed(2)} | Price: $${price}\n` +
    `RSI(3): ${indicators.rsi3.toFixed(2)} | Regime: ${regime.reason}`
  );
  return null;
}

async function run() {
  checkOnboarding();
  initCsv();
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Claude Trading Bot");
  console.log(`  ${new Date().toISOString()}`);
  console.log(
    `  Mode: ${CONFIG.paperTrading ? "📋 PAPER TRADING" : "🔴 LIVE TRADING"}`,
  );
  console.log("═══════════════════════════════════════════════════════════");

  // Load strategy
  const rules = JSON.parse(readFileSync("rules.json", "utf8"));
  console.log(`\nStrategy: ${rules.strategy.name}`);

  // Load log and check daily limits
  const log = loadLog();
  const withinLimits = checkTradeLimits(log);
  if (!withinLimits) {
    console.log("\nBot stopping — trade limits reached for today.");
    return;
  }

  const watchlist = rules.watchlist || [CONFIG.symbol];
  const executedThisRun = [];

  for (const symbol of watchlist) {
    console.log(`\n${"═".repeat(59)}`);
    console.log(`  Symbol: ${symbol} | Timeframe: ${CONFIG.timeframe}`);
    console.log(`${"═".repeat(59)}`);

    // Decide on closed candles only (strategy.mjs, shared with the backtest)
    let candles4h, candles1h;
    try {
      [candles4h, candles1h] = await Promise.all([
        fetchCandles(symbol, "4H", 300),
        fetchCandles(symbol, "1H", 30),
      ]);
    } catch (err) {
      console.log(`🚫 Market data unavailable (${err.message}) — skipping.`);
      continue;
    }
    const decision = decide({ candles4h, candles1h, now: Date.now() });

    if (decision.action === "SKIP") {
      console.log(`🚫 ${decision.reason}. Skipping.`);
      continue;
    }

    const { price, atr, candleTime, indicators, conditions, entryMode, direction } = decision;
    const { ema8, ema21, vwap, rsi3 } = indicators;
    console.log(`  Price: $${price} | EMA(8): $${ema8.toFixed(4)} | EMA(21): $${ema21.toFixed(4)}`);
    console.log(`  VWAP: $${vwap.toFixed(4)} | RSI(3): ${rsi3.toFixed(2)} | ATR(14): $${atr.toFixed(4)}`);
    conditions.forEach((c) =>
      console.log(`  ${c.pass ? "✅" : "🚫"} ${c.label} | Required: ${c.required} | Actual: ${c.actual}`),
    );

    if (log.trades.some((t) => t.symbol === symbol && t.candleTime === candleTime)) {
      console.log("🚫 Already decided on this candle. Skipping.");
      continue;
    }

    const logEntry = {
      timestamp: new Date().toISOString(),
      symbol,
      timeframe: CONFIG.timeframe,
      candleTime,
      price,
      indicators,
      conditions,
      allPass: decision.action !== "NONE",
      entryMode,
      tradeDirection: direction,
      tradeSize: 0,
      orderPlaced: false,
      orderId: null,
      paperTrading: CONFIG.paperTrading,
      limits: {
        maxTradeSizeUSD: CONFIG.maxTradeSizeUSD,
        maxTradesPerDay: CONFIG.maxTradesPerDay,
        tradesToday: countTodaysTrades(log),
      },
    };

    if (decision.action === "SHORT_SIGNAL") {
      console.log(`\n⚠️  SHORT signal [${entryMode}] — spot cannot short, no order placed.`);
      await sendTelegram(
        `📉 *SHORT SIGNAL — ${symbol}*\n` +
        `Mode: ${entryMode} | Price: $${price} | RSI(3): ${rsi3.toFixed(2)}\n` +
        `⚠️ Spot only — no order placed.`
      );
    } else if (decision.action === "BUY") {
      const refusal = await tryBuy({ symbol, decision, log, logEntry, executedThisRun });
      if (refusal) {
        logEntry.error = refusal;
        console.log(`🚫 NO ORDER — ${refusal}`);
        await sendTelegram(`⚠️ *NO ORDER — ${symbol}*\n${refusal}`);
      }
    } else {
      console.log("🚫 Entry conditions not met.");
    }

    // Save decision log
    log.trades.push(logEntry);
    saveLog(log);
    console.log(`\nDecision log saved → ${LOG_FILE}`);

    // Write tax CSV row for every run (executed, paper, or blocked)
    writeTradeCsv(logEntry);
  }

  console.log("\n" + "═".repeat(59) + "\n");
}

if (process.argv.includes("--tax-summary")) {
  generateTaxSummary();
} else {
  run().catch((err) => {
    console.error("Bot error:", err);
    process.exit(1);
  });
}
