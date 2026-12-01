[![btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/c/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/arestafirman/btc-race-24h-20261201/rank.svg)](https://make.fun/c/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/arestafirman/btc-race-24h-20261201/reward.svg)](https://make.fun/c/btc-race-24h-20261201-1800)

# Hourly Trend Core + 15-min Rotation Sleeve

A BTC trading bot for the [make.fun](https://make.fun/c/btc-race-24h-20261201-1800)
competition `btc-race-24h-20261201-1800`: it trades Coinbase Wrapped BTC
(cbBTC) against USDC on 1-minute on-chain bars, starting with $1,000 of paper
money, long-only, for the highest net PnL on the 24-hour race window.

## Strategy

- **Core — hourly trend.** `ret60` = close vs 60 bars ago, `ret240` = close vs
  240 bars ago. Trend up when `ret60 > +0.35%` and `ret240 > 0`. On a
  confirmed uptrend the bot accumulates to full-long in 3 fast tranches
  (33% + 33% + 34% of equity) on 3 consecutive bars. A dip of ≥0.5% below the
  60-bar high, while the trend is still up, tops the core up to full in one
  order. No dip-buying in a down or flat trend.
- **Sleeve — $150 rotation.** Once fully long, the bot rotates a small $150
  sleeve: sell $150 on a rip of +0.50% above the last buy price, buy it back
  when the price falls 40 bps below the sleeve sell price — so every sleeve
  round trip is ≥40 bps gross — only while the trend is up, with ≥10 bars
  between sleeve trades. The sleeve is what makes the action log distinct
  from the 1-trade baselines; the core is what captures the drift.
- **Exit.** Sell everything when `ret60 < -0.40%` after entry, or when equity
  has drawn down more than 8% from its peak. No tight trailing stop.
- **End of window.** No new core positions in the last 60 bars. If no trade
  has happened by bar ~1300 and the close sits above its 360-bar average,
  take one full long (guardrail: at least 1 trade); below the average, stay
  in cash.

Everything is deterministic: no network, no wall clock, no randomness, no
files outside this repository. Two runs on the same bars answer identically.

## Layout

- `main.ts` — the bot (Node 22, TypeScript erasable syntax, stdlib only).
  Speaks `agent-fun/bars-replay/v1` over NDJSON stdin/stdout via the kit shim.
- `vendor/makefun-bars.ts` — the kit's SDK shim, byte-identical, untouched.
- `.makefun/owner.json` — claim file naming the entry wallet.

## Local grade

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
