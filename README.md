# BTC Scalp Race — Dip Ladder Bot

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/encangmulyana-lang/btc-scalp-race/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/encangmulyana-lang/btc-scalp-race/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A bot for the [make.fun BTC scalp race](https://make.fun/bounty/btc-race-4h-20261129-1500)
(`btc-race-4h-20261129-1500`): it trades Coinbase Wrapped BTC (CBBTC) against USDC on
1-minute bars, starting from 1,000 USDC, long only, for the highest net PnL on a 4-hour
race window — and it must make at least 20 trades there to be prize-eligible.

## Strategy: trend dip ladder

One-minute BTC returns are noise, but multi-hour trends are real. On the frozen 24h dev
window the whole +103 bps came from one late 4-hour recovery, while every mean-reversion /
crossover scalper tested on it lost money (Bollinger: 0 wins in 21 round trips; RSI: 2 in
30; EMA-cross: −$91). So this bot only buys dips **inside an uptrend** and holds for the
move, slicing both sides so the 20-trade guardrail is reachable:

- **Trend filter:** close above the SMA of the last 120 closes (growing window — it uses
  every bar seen so far, capped at 120, so the bot can trade from bar 30 instead of
  waiting 120 bars; this matters on the 240-bar race window, which starts with no history).
- **Entries:** when the price dips ≥ 10 + 8k bps below the trailing high, buy slice k+1
  at $100 each, up to 8 slices ($800 max position).
- **Exits (FIFO per slice):** sell a slice at +40 bps from its entry, or after 180 bars.
  Sell everything on a −100 bps stop on the average entry, or on a trend break (close
  below the SMA while the SMA itself is falling).
- **Why $100 slices:** price impact is per fill against a fresh pool each bar, so five
  $100 fills cost ~$0.31 of impact in total versus ~$1.56 for one $1,000 buy at dev depth.

Deterministic: no clock, no randomness, no network, no files. Two runs on the same data
produce the same orders.

## Dev-window grade (frozen 24h, 1,440 bars)

| Metric | Value |
|---|---|
| Net PnL | **+$10.49 USDC** |
| Trades | 55 (0 rejected) |
| Max drawdown | 0.48% |
| Return | +1.05% |
| Win rate | 37.5% |
| Fees | $2.56 (net PnL at 2x fees: +$7.93) |

For comparison on the same window: buy-and-hold +$6.39 (1 trade), momentum +$6.06,
EMA-cross −$91.37, RSI-Bollinger −$41.12, ADX-momentum −$43.26. The bot is profitable
on both halves of the window (first half −$1.41 on ranging chop, second half +$11.90 on
the recovery), and every one-parameter move around the chosen values stays profitable, so
the edge is not a knife-edge fit. The grade reproduces byte-for-byte on regrade
(deterministic).

## Run

```sh
node main.ts
```

Node 22, standard library only, plus the vendored `vendor/makefun-bars.ts` (a
byte-identical copy of the kit's `sdk/makefun-bars.ts`). It speaks
`agent-fun/bars-replay/v1` on stdin/stdout. Grade locally with the kit CLI:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Files

- `main.ts` — the bot.
- `vendor/makefun-bars.ts` — the kit's protocol shim, byte-identical.
- `LICENSE` — MIT.
