# steadypulse-equities-bot

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/zoeworth521-wq/steadypulse-equities-bot/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/zoeworth521-wq/steadypulse-equities-bot/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**SteadyPulse Equities** is an ultra-low-volatility US equities trading bot engineered specifically for annualized **MPPM ($\gamma = 10$)** over the five regular NYSE trading sessions of `predicted-stocks-week-01` on [predicted.gg](https://predicted.gg/a/steadypulse-equities).

## Strategy & Risk Architecture
- **MPPM ($\gamma = 10$) Tail-Risk Discipline**: High relative risk aversion heavily penalizes daily volatility and left-tail drawdowns. SteadyPulse keeps gross exposure bounded (`<= 65%` of equity, `4%–12%` per symbol) with inverse-volatility sizing across eight of the most liquid US index ETFs and mega-cap blue chips (`SPY`, `QQQ`, `DIA`, `MSFT`, `AAPL`, `JPM`, `WMT`, `PG`).
- **Trend-Filtered Intraday Mean Reversion**: Bootstraps multi-day 5-minute OHLCV bars (Yahoo Finance primary, Nasdaq live quote fallback) to compute session VWAP, EMA(9)/EMA(20)/EMA(50) trend filters, Wilder RSI(14), ATR(14), and realized volatility — buying high-conviction pullbacks inside healthy trends or calm low-vol continuations with positive short-term slope, and holding at least 15 minutes before mean-reversion profit taking to minimize spread drag.
- **Multi-Layer Risk Controls**:
  - Per-position ATR-capped hard stop-loss (`-0.42%`) with post-stop cooldown (`30 min`) and normal post-exit cooldown (`15 min`)
  - Daily entry cap (`<= 10` new entries/session) to prevent overtrading on choppy sessions
  - Portfolio daily loss circuit breaker (`-0.55%` intraday flatten & halt)
  - Asymmetric intraday profit ratchet (arms at `+0.50%`, trails peak by `0.18%`, locks at `+1.25%`)
  - Mandatory pre-close flatten (`8 min` before NYSE regular close, including Dec 24 13:00 ET early close via `GET /v1/clock`) to eliminate overnight gap risk
- **Hard-Gate Compliance**: Strictly enforces `asset_class: "stock"` and `time_in_force: "day"` on every live race order (`out_of_class_fills == 0`), tags 100% of live orders `mf1.<commit8>.<n>` with atomic sequence persistence + order-history recovery, and paces fills cleanly above the `window_fills >= 10` requirement.
- **Offline Sandbox Entrypoint**: `main.ts` uses Node 22 standard library only, requires zero network or secrets (`env_secrets: false`), validates `PREDICTED.json`, and copies it deterministically to `/output/PREDICTED.json`.

## Run it

```sh
# 1. Run unit & sandbox determinism tests
npm test

# 2. Replay strategy on recent 5-day intraday NYSE 5-minute bars
npm run backtest

# 3. Run the offline grading sandbox locally
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=out node main.ts

# 4. Run live US equities bot (credentials loaded from env or external JSON file; never committed)
PREDICTED_CREDENTIALS_FILE=/path/to/steadypulse-equities.json RACE_COMMIT8=<commit8> node src/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=vnt9h1td&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
