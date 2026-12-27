// Runs the real bot.js against a mock exchange and inspects what it tried to send.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const here = fileURLToPath(new URL(".", import.meta.url));
const BOT = process.env.BOT_UNDER_TEST || join(here, "..", "bot.js");
const { privateKey } = crypto.generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function runBot({ kind, live = false, runs = 1, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "bot-"));
  try {
    writeFileSync(join(dir, ".env"), "");
    writeFileSync(join(dir, "rules.json"), JSON.stringify({ strategy: { name: "test" }, watchlist: ["BTCUSDT"] }));
    const calls = join(dir, "calls.jsonl");
    writeFileSync(calls, "");
    let out = "";
    for (let i = 0; i < runs; i++) {
      const r = spawnSync(process.execPath, ["--import", pathToFileURL(join(here, "mock-exchange.mjs")).href, BOT], {
        cwd: dir, encoding: "utf8", timeout: 30_000,
        env: {
          PATH: process.env.PATH, HOME: dir, BITGET_API_KEY: "k", BITGET_SECRET_KEY: privateKey, BITGET_PASSPHRASE: "p",
          ANTHROPIC_API_KEY: "test", PAPER_TRADING: live ? "false" : "true", MAX_TRADE_SIZE_USD: "50",
          MOCK_KIND: kind, MOCK_CALLS: calls, ...env,
        },
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      out += r.stdout;
    }
    const log = join(dir, "safety-check-log.json");
    return {
      out,
      orders: readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l))
        .filter((c) => c.method === "POST" && c.url.includes("/orders")).map((c) => JSON.parse(c.body)),
      trades: existsSync(log) ? JSON.parse(readFileSync(log, "utf8")).trades : [],
      csv: readFileSync(join(dir, "trades.csv"), "utf8").trim().split("\n").slice(2),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("live mode: a short signal never buys", () => {
  const r = runBot({ kind: "short", live: true });
  assert.deepEqual(r.orders, []);
  assert.match(r.out, /SHORT signal/i);
  assert.match(r.csv[0], /BLOCKED/); // and is not recorded as a purchase
});

test("live mode: a buy signal is refused because no exit is attached", () => {
  const r = runBot({ kind: "buy", live: true });
  assert.deepEqual(r.orders, []);
  assert.match(r.out, /no stop attached/);
  assert.equal(r.trades[0].orderPlaced, false);
  assert.match(r.csv[0], /BLOCKED/);
});

test("paper mode: a buy signal is recorded once, even across repeated runs", () => {
  const r = runBot({ kind: "buy", runs: 2 });
  assert.deepEqual(r.orders, []);
  assert.equal(r.trades.filter((t) => t.orderPlaced).length, 1);
  assert.equal(r.trades[0].tradeSize, 50);
});

test("paper mode: a candle still forming does not change the decision", () => {
  const r = runBot({ kind: "buy", env: { MOCK_FORMING: "1" } });
  assert.equal(r.trades[0].orderPlaced, true);
  assert.equal(r.trades[0].price, 100.05);
});

test("a failed or missing regime check blocks the trade", () => {
  for (const env of [{ MOCK_FAIL: "regime" }, { ANTHROPIC_API_KEY: "" }]) {
    const r = runBot({ kind: "buy", env });
    assert.equal(r.trades[0].orderPlaced, false);
    assert.match(r.trades[0].error, /Regime veto/);
  }
});

test("live mode: a failed account check or an empty account blocks the trade", () => {
  assert.match(runBot({ kind: "buy", live: true, env: { MOCK_FAIL: "accounts" } }).trades[0].error, /Portfolio check failed/);
  assert.match(runBot({ kind: "buy", live: true, env: { MOCK_USDC: "0" } }).trades[0].error, /No USDC/);
});
