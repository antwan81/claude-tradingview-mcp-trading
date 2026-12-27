# Backtest result: retire the bot

Run once under [PROTOCOL.md](PROTOCOL.md), which was committed first (`108d130`). Fees 0.10% per side.

**Build period (Aug 2017 – 17 Feb 2024).** Luck bar: Sharpe 0.37.

| Variant | Trades | Avg per trade, after fees | Sharpe | Beats luck |
|---|---|---|---|---|
| V1: RSI crosses above 50 | 1,737 | -0.03% | 0.15 | No |
| V2: RSI crosses 50 either way | 1,869 | -0.09% | -0.19 | No |
| **V3: close below EMA(8)** | 1,702 | +0.21% | 0.69 | **Yes** |
| V4: 0.3% stop, as documented | 2,052 | -0.15% | -1.22 | No |

Buy-and-hold over the same period: Sharpe 1.18.

**Sealed period (17 Feb 2024 – 30 Nov 2026), opened once for V3.**

| | Trades | Avg per trade | Sharpe | Pass |
|---|---|---|---|---|
| V3 | 829 | +0.01% ($3 in total on $50 trades) | 0.02 | **No** |
| Buy-and-hold | – | – | 0.07 | – |

## Reading it
- V3 makes 0.21% per trade before fees and pays 0.20% in fees. Slippage, which was not simulated,
  would probably push it below zero.
- 0.02 against 0.07 is not a meaningful gap over 33 months. The finding is not "worse than holding";
  it is "no sign of an edge once the data was new".
- In the 1.2% per side stress case, every variant loses about 2% per trade.
- SUI (report-only, build period): negative for all four variants, on about 37 trades each.
- A separate Python implementation gave V3 1,705 build trades and a sealed Sharpe of 0.01.

The sealed period is now used. Testing more ideas on it would no longer be a fair test.

## Reproduce
    node backtest/fetch-data.mjs
    node backtest/run.mjs backtest/data
