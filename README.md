# hourly-solana-trading-bot-dec23

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Bangzo1708/hourly-solana-trading-bot-dec23/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Bangzo1708/hourly-solana-trading-bot-dec23/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

Hourly Solana trend-rotation trading bot for the make.fun bars-replay
harness (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF on 1h bars). It
starts near the equal-weight buy-and-hold book it has to beat and earns its
margin from asymmetry: every 12 hours it checks three slow signals — a
per-symbol 24h-EMA trend switch with hysteresis, a market-regime switch
(median 18h return across the universe) that scales the whole book to 30%
when risk is off, and a 5% drawdown brake that halves targets. On-trend
names target 15% each (pro-rated to at most 98% of equity), a 3%-of-equity
dead-band keeps turnover low, and a hard stop exits any position down 6%
from average cost. Everything is a pure function of the bars seen so far —
no clock, no randomness, no network — so two runs on the same window
produce byte-identical orders. On the kit dev tape (136 hourly bars) it
lost 4.60% against buy-and-hold's 8.69% (+4.09 pp), and beat the baseline
in 53.8% of rolling 72h windows; see BACKTEST.md for the full numbers.

## Run it

```sh
# entrypoint main.ts is executed by the make.fun bars-replay harness;
# local backtest against the kit dev dataset:
node backtest.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=dkj7ja9h&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
