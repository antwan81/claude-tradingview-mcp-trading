// Downloads checksum-verified Binance history. usage: node backtest/fetch-data.mjs [out-dir]
// Needs `unzip`. If data.binance.vision is blocked, set BINANCE_DATA_URL to the same bucket on S3:
// https://s3-ap-northeast-1.amazonaws.com/data.binance.vision
import { createHash } from "crypto";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

const OUT = process.argv[2] ?? "backtest/data";
const BASE = process.env.BINANCE_DATA_URL ?? "https://data.binance.vision";
const FIRST = { BTC: "2017-08", ETH: "2017-08", LINK: "2019-01", SOL: "2020-08", SUI: "2023-05", ADA: "2018-04", AVAX: "2020-09", DOGE: "2019-07" };
const LAST = "2026-11";
mkdirSync(OUT, { recursive: true });

function months(from) {
  const out = [];
  for (let [y, m] = from.split("-").map(Number); ; m === 12 ? (y++, (m = 1)) : m++) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (out.at(-1) === LAST) return out;
  }
}
async function get(url, tries = 4) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (tries <= 1) throw err;
    return get(url, tries - 1);
  }
}
async function month(symbol, interval, m) {
  const name = `${symbol}-${interval}-${m}.zip`;
  const url = `${BASE}/data/spot/monthly/klines/${symbol}/${interval}/${name}`;
  const [zip, sum] = await Promise.all([get(url), get(`${url}.CHECKSUM`)]);
  if (createHash("sha256").update(zip).digest("hex") !== sum.toString().split(/\s/)[0]) throw new Error(`Bad checksum: ${name}`);
  const tmp = join(OUT, name);
  writeFileSync(tmp, zip);
  const text = execFileSync("unzip", ["-p", tmp], { encoding: "utf8", maxBuffer: 1 << 28 });
  rmSync(tmp);
  return text.trim().split("\n").filter((l) => /^\d/.test(l)).map((l) => {
    const f = l.trim().split(",").slice(0, 6);
    if (f[0].length > 13) f[0] = f[0].slice(0, 13); // newer files use microseconds
    return f;
  });
}
await Promise.all(Object.entries(FIRST).flatMap(([c, from]) => ["4h", "1h"].map(async (interval) => {
  const rows = [];
  const list = months(from);
  for (let i = 0; i < list.length; i += 4) {
    rows.push(...(await Promise.all(list.slice(i, i + 4).map((m) => month(`${c}USDT`, interval, m)))).flat());
  }
  const unique = [...new Map(rows.map((r) => [Number(r[0]), r.join(",")])).entries()].sort((a, b) => a[0] - b[0]);
  writeFileSync(join(OUT, `${c}USDT-${interval}.csv`), ["time,open,high,low,close,volume", ...unique.map((u) => u[1])].join("\n") + "\n");
  console.log(`${c} ${interval}: ${unique.length} candles`);
})));
