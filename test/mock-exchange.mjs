// Preloaded into bot.js by the end-to-end tests: fixed clock, no real network.
import { appendFileSync } from "fs";
import { NOW, LAST_CLOSE, series } from "./helpers.mjs";

const { MOCK_KIND, MOCK_CALLS, MOCK_FAIL = "", MOCK_USDC = "500", MOCK_FORMING } = process.env;
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...a) { a.length ? super(...a) : super(NOW); }
  static now() { return NOW; }
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = async (input, init = {}) => {
  const url = String(input.url ?? input);
  const method = init.method ?? "GET";
  appendFileSync(MOCK_CALLS, JSON.stringify({ method, url, body: typeof init.body === "string" ? init.body : null }) + "\n");
  if (url.includes("okx.com")) {
    const step = url.includes("bar=4H") ? 14_400_000 : 3_600_000;
    const rows = series(MOCK_KIND, step);
    if (MOCK_FORMING) rows.push({ time: LAST_CLOSE, open: 100, high: 900, low: 1, close: 500, volume: 1 });
    return json({ code: "0", data: rows.reverse().map((c) => [c.time, c.open, c.high, c.low, c.close, c.volume].map(String)) });
  }
  if (url.includes("anthropic.com")) {
    if (MOCK_FAIL === "regime") return json({ type: "error", error: { type: "invalid_request_error", message: "mock" } }, 400);
    return json({ id: "m", type: "message", role: "assistant", model: "m", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: '{"approved": true, "reason": "clear"}' }] });
  }
  if (url.includes("/brokerage/accounts")) {
    if (MOCK_FAIL === "accounts") return json({}, 500);
    return json({ accounts: [{ currency: "USDC", available_balance: { value: MOCK_USDC } }], has_next: false });
  }
  if (url.includes("/brokerage/orders")) return json({ success: true, success_response: { order_id: "MOCK-ORDER" } });
  throw new Error(`Unexpected request in test: ${method} ${url}`);
};
