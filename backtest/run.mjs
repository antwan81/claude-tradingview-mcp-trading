// Runs PROTOCOL.md. usage: node backtest/run.mjs <data-dir>
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { buyAndHold, luckBar, prepare, sharpe, simulate } from "./engine.mjs";

const DIR = process.argv[2] ?? "backtest/data";
const DECIDING = ["BTCUSDT", "ETHUSDT", "LINKUSDT", "SOLUSDT", "ADAUSDT", "AVAXUSDT", "DOGEUSDT"];
const START = Date.UTC(2017, 7, 17);
const SPLIT = Date.UTC(2024, 1, 17);
const END = Date.UTC(2026, 11, 1);
const FEE = 0.001;
const STRESS_FEE = 0.012;
const VARIANTS = [
  { id: "V1", exit: "rsiUp" },
  { id: "V2", exit: "rsiAny" },
  { id: "V3", exit: "ema8" },
  { id: "V4", exit: "rsiUp", stopPct: 0.003 },
];

const load = (symbol, interval) =>
  readFileSync(join(DIR, `${symbol}-${interval}.csv`), "utf8").trim().split("\n").slice(1).map((l) => {
    const [time, open, high, low, close, volume] = l.split(",").map(Number);
    return { time, open, high, low, close, volume };
  });
// Sealed bars are not even loaded unless a variant earns it.
const coin = (s, until) => prepare(s, load(s, "4h").filter((b) => b.time < until), load(s, "1h").filter((b) => b.time < until));
const mean = (x) => x.reduce((a, b) => a + b, 0) / (x.length || 1);
const pct = (x) => `${(100 * x).toFixed(2)}%`;
const describe = ({ trades, returns }) => ({
  trades: trades.length,
  sharpe: sharpe(returns).toFixed(2),
  "win rate": pct(mean(trades.map((t) => (t.net > 0 ? 1 : 0)))),
  "avg gross": pct(mean(trades.map((t) => t.gross))),
  "avg net": pct(mean(trades.map((t) => t.net))),
  "P&L on $50 trades": `$${(50 * trades.reduce((a, t) => a + t.net, 0)).toFixed(0)}`,
});

const coins = DECIDING.map((s) => coin(s, SPLIT));
const build = { coins, from: START, to: SPLIT };
const bh = sharpe(buyAndHold(build));
const { bar } = luckBar({ ...build, variants: VARIANTS, fee: FEE, draws: 1000, seed: 1 });
console.log(`Build period to ${new Date(SPLIT).toISOString().slice(0, 10)} | luck bar ${bar.toFixed(2)} | buy-and-hold Sharpe ${bh.toFixed(2)}`);

const rows = VARIANTS.map((variant) => {
  const r = simulate({ ...build, variant, fee: FEE });
  const pass = r.trades.length >= 100 && sharpe(r.returns) > bar;
  return { variant, r, pass };
});
console.table(Object.fromEntries(rows.map(({ variant, r, pass }) => [variant.id, { ...describe(r), "beats luck": pass }])));
console.log(`Stress case, ${pct(STRESS_FEE)} per side`);
console.table(Object.fromEntries(VARIANTS.map((v) => [v.id, describe(simulate({ ...build, variant: v, fee: STRESS_FEE }))])));
const sui = [coin("SUIUSDT", SPLIT)];
console.log("SUI only (report-only)");
console.table(Object.fromEntries(VARIANTS.map((v) => [v.id, describe(simulate({ ...build, coins: sui, variant: v, fee: FEE }))])));

const survivors = rows.filter((x) => x.pass);
let verdict = "RETIRE: no variant beat luck in the build period. The sealed period stays sealed.";
const sealed = {};
if (survivors.length) {
  const full = DECIDING.map((s) => coin(s, END));
  const window = { coins: full, from: SPLIT, to: END };
  const hold = sharpe(buyAndHold(window));
  for (const { variant } of survivors) {
    const r = simulate({ ...window, variant, fee: FEE });
    const s = sharpe(r.returns);
    sealed[variant.id] = { ...describe(r), "buy-and-hold": hold.toFixed(2), pass: s > hold && s > 0 };
  }
  console.log("Sealed period");
  console.table(sealed);
  const winners = Object.keys(sealed).filter((id) => sealed[id].pass);
  verdict = winners.length ? `PASS: ${winners.join(", ")}` : "RETIRE: nothing held up in the sealed period.";
}
console.log(`\n${verdict}`);
writeFileSync(new URL("trials.csv", import.meta.url), [
  "variant,trades,build_sharpe,luck_bar,beats_luck,sealed_sharpe,sealed_pass",
  ...rows.map(({ variant: v, r, pass }) => [v.id, r.trades.length, sharpe(r.returns).toFixed(3), bar.toFixed(3), pass, sealed[v.id]?.sharpe ?? "sealed", sealed[v.id]?.pass ?? "n/a"].join(",")),
].join("\n") + "\n");
