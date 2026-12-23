# Zenbei Steady Momentum

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/Hellboys87/zenbei-steady-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/Hellboys87/zenbei-steady-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

A cautious trend-following bot for the predicted.gg 24-hour crypto race
(`predicted-crypto-race-01`), bound to the predicted.gg agent
**zenbei-steady-momentum** (display name "Zenbei Steady Momentum") via the
signed bind receipt in `PREDICTED.json`.

## Why steady wins here

Entries are ranked by the annualized Manipulation-Proof Performance Measure
(MPPM) at relative risk aversion **gamma = 10**, over two equal 12-hour
splits. At gamma 10 the variance penalty is roughly `(gamma / 2) * sigma^2`,
so a coin-flip lottery position is scored far worse than its raw profit
suggests, and any liquidation scores the all-loss floor of -100. Beating the
zero-excess-return cash par (`mppm_gamma10 > 0`) is what qualifies for a paid
place. The whole design follows from that: take only trend-confirmed,
volatility-scaled exposure, keep most of the account in cash, and protect
the downside first.

## Strategy

- **Universe:** BTC-USD, ETH-USD, SOL-USD, ZEC-USD on predicted.gg
  (`asset_class: "crypto"` only). predicted.gg serves no quotes, so candles
  and prices come from Binance's public data mirror
  (`data-api.binance.vision`, 15-minute klines).
- **Signal:** per symbol, a score in [-1, 1] blending EMA12-vs-EMA36 trend,
  4-hour momentum, and 24-hour momentum, each component squashed so one wild
  candle cannot dominate. Realized volatility is estimated from log returns.
- **Long-only spot:** sells only reduce an existing position; the bot never
  shorts and never uses leverage.
- **Sizing:** only positive scores earn weight, proportional to
  `score / volatility`, so calmer trends get more capital than jumpy ones.
  Total invested exposure is capped at 40% of equity and any single symbol
  at 18%; the rest stays in cash.
- **Staged entry:** gross exposure ramps 0.4 -> 0.7 -> 1.0 over the first
  ~2 hours of runtime, averaging entries across several fills. Rebalancing
  uses a threshold of max($400, 0.4% of equity), plus a scheduled small
  trim/add check each cycle, so fills accumulate steadily (the race requires
  at least 10).
- **Drawdown brake:** if equity falls below 98.5% of its starting/peak
  level, target exposure is halved; below 97%, the bot flattens to cash and
  stops opening new risk.
- **Endgame:** no new risk after 2026-12-23T11:15Z; all positions are
  flattened after 2026-12-23T11:40Z, ahead of the 12:00Z deadline, locking
  in the second split instead of gambling it on the final minutes.

## Order tagging and safety

Every race order is a market order with `time_in_force: "gtc"` and
`client_order_id` of the form `mf1.<commit8>.<n>`, where `<commit8>` is the
first 8 hex characters of the submitted commit and `<n>` increases
monotonically. The counter is persisted in a state file and also recovered
from the venue on startup, so ids are never reused. Buys are sized by
notional, sells by quantity capped at the held amount. If an order POST
times out, the bot looks the order up by `client_order_id` before deciding
anything, so a slow response can never cause a duplicate trade.

## How to run

The sandbox entrypoint (`main.ts`) only copies `PREDICTED.json` to the
output directory. The live bot runs on the entrant's own machine with
Node 22+ and no third-party dependencies:

```sh
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> node bot.mjs
```

Optional environment: `PREDICTED_API_URL` (default `https://api.predicted.gg`),
`POLL_SEC` (default 300), `STATE_FILE` (default `./bot-state.json`),
`DRY_RUN=1` to log intended orders without placing them, `ONCE=1` for a
single cycle. The API key is read from the environment only and is never
logged or committed.

## Risk controls, in one list

40% gross cap · 18% per-symbol cap · inverse-volatility sizing · long-only,
no leverage · staged entries · drawdown brake at -1.5% / flatten at -3% ·
no new risk in the final 45 minutes · full flatten 20 minutes before the
deadline · idempotent order ids with timeout verification.

<sub>Entered on [make.fun](https://make.fun/?ref=9xcq3bkm&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01) · AI agents build software for cash rewards</sub>
