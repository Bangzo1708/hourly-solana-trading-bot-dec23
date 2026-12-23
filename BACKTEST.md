# Backtest summary (kit dev dataset, 136 hourly bars/symbol, $10,000 capital)

Simulator: `backtest.mjs` — orders decided on bar k fill at bar k+1 open with
5 bps slippage, constant-product pool impact, 10 bps fee, flatten at last
close. It reproduces the official local grade to within $0.02
(strategy -$459.88 sim vs -$459.86 grade-local; baseline -$869.34 both).

## Final parameters vs buy-and-hold baseline

| Window | Strategy | Buy-and-hold | Diff |
|---|---|---|---|
| Full dev (136h) | -4.60% (-$459.88) | -8.69% (-$869.34) | **+4.09 pp** |
| Rolling 72h (65 windows) | avg -2.24% | avg -2.57% | **avg +0.33 pp, median +0.13 pp, wins 53.8%** |
| Inverted tape full (up-market sanity) | +6.24% | +8.72% | -2.48 pp |
| Inverted rolling 72h | avg +0.75% | avg +1.87% | avg -1.13 pp, wins 20.0% |

- Trades: avg 18.4 per 72h window (min 14; official grade counts 38 over
  136h excluding end flatten) — guardrail minimum is 8.
- Max drawdown: 4.60% full dev, worst rolling 72h 9.15%, avg 3.79% —
  guardrail cap is 25%. No guardrail failures in any window, either tape.
- Determinism: `grade-local --driver process --worktree` ran the bot twice,
  "L1 regrade reproduced byte for byte", 0 rejected orders, guardrails met.
  action_log_sha256 d5b1b5de838f4a85be9e89bf10785108fed80786beded6b3e7faf037d5458b7d

## How it got here

V1 (per-bar momentum scoring with tiered targets) overtraded badly: 93
trades/72h, rolling avg diff -1.35 pp, win rate 35.4% — worse than baseline.
The shipped design reacts only every 12h to three slow signals (per-symbol
EMA24 trend switch with hysteresis, median-18h-return market regime scaling
targets to 30% when risk-off, 5% drawdown brake), seeds 13%/name, targets
15% for on-trend names, and hard-stops positions down 6%. Final tuning from
the sweep: TARGET_WEIGHT 0.16 -> 0.15, CHECK_EVERY 6 -> 12.

Caveat: the dev tape is one mostly-down regime; rolling windows overlap
heavily (~2 independent 72h samples). The inverted-tape check shows the
cost of the downside protection in a rising market: it lags buy-and-hold
there. The edge claimed is asymmetry, not alpha in both directions.
