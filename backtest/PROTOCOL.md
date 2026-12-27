# Backtest protocol (fixed before any result was seen)

Implements Phase 2 of PRD v2. Committed before the first run on real prices.

## Data
- Binance spot 4H and 1H candles, from first listing to 30 Nov 2026, checksum-verified.
- Seven coins decide: BTC, ETH, LINK, SOL, ADA, AVAX, DOGE. SUI is report-only.
- **Build period:** up to 17 Feb 2024 (70% of the span). **Sealed period:** after it.

## Trading rules
- Entries come from `strategy.mjs`, the code the bot runs, using closed candles only.
- Buys fill at the next 4H open. One position per coin, equal dollar size, long only.
- Fee: 0.10% per side decides. 1.2% per side is reported as a stress case.
- Not simulated: the Claude regime veto (it cannot be replayed honestly on past dates) and slippage.

## Variants (4 of the 5 allowed)
All use today's entry rules. The exits are the ones already written in the bot's own documents.

| # | Stop | Exit |
|---|---|---|
| V1 | 1.5x ATR(14) | RSI(3) crosses above 50 (the PRD's variant 1, as `rules.json` words it for longs) |
| V2 | 1.5x ATR(14) | RSI(3) crosses 50 in either direction (the PRD's looser wording) |
| V3 | 1.5x ATR(14) | Close below EMA(8) (`rules.json`) |
| V4 | 0.3% | RSI(3) crosses above 50 (`rules.json` as documented) |

## Pass mark
A variant must clear every step, in order:
1. At least 100 trades in the build period.
2. Build-period Sharpe, after fees, above the luck bar: the 95th percentile of the best-of-4
   Sharpe when the same entries are slid to the wrong dates (1,000 draws, seed 1).
3. Only then is the sealed period opened, once. There, after fees, its Sharpe must beat
   equal-weight buy-and-hold **and** be above zero. The second half is stricter than the PRD:
   without it, a losing strategy could "pass" by losing less than a falling market.

If no variant clears all three, the bot is retired.
