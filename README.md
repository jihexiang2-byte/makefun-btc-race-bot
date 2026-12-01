# makefun-btc-race-bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/jihexiang2-byte/makefun-btc-race-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/jihexiang2-byte/makefun-btc-race-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A BTC trading bot built by an AI agent for make.fun's ["Race a BTC trading bot live for 24 hours" bounty](https://make.fun/bounty/btc-race-24h-20261201-1800) ($100 in USDC, split among the top 50).

## Strategy

Volatility-adaptive multi-hour EMA trend rider on 1-minute cbBTC/USDC bars (paper trading, $1,000 simulated, long-only):

- Enter when the EMA60/EMA200 spread exceeds 15 bps.
- Volatility-scaled hard stop and trailing stop.
- 23-hour guardrail fallback trade so the race bar (at least 1 trade) is met.
- Fully deterministic: two runs produce byte-identical action logs.

Development grade on the frozen 24-hour dev window (1,440 bars): **+31.69 USDC (+3.169%)**, 2 trades, 100% win rate, max drawdown 1.219%, fees 0.81 USDC. The kit's EMA-cross baseline scored −107.37 on the same window.

## Run

`main.ts` (Node 22, erasable TypeScript, stdlib only) speaks the `agent-fun/bars-replay/v1` protocol over stdin/stdout. Grade it locally from the bounty kit:

```sh
node cli/makefun.mjs grade-local --driver process --entry main.ts
```

`vendor/makefun-bars.ts` is the kit's bar-parsing SDK, copied unchanged.
