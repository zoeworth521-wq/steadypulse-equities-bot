// Realistic 5-day intraday replay backtest on live Yahoo Finance 5-minute OHLCV bars.
// Simulates realistic bid/ask half-spread + fee drag across the 8-symbol SteadyPulse universe,
// computing daily equity splits, total fills, max drawdown, and annualized MPPM(gamma=10).

import { DEFAULT_SYMBOLS } from '../src/config.mjs';
import { computeMaxDrawdown, computeMppm } from '../src/indicators.mjs';
import { fetchYahooBars } from '../src/market-data.mjs';
import { createDefaultState, ensureSessionDayState } from '../src/state-store.mjs';
import { evaluateStrategy, formatNyDateKey } from '../src/strategy.mjs';

const RISK = {
  maxPosFrac: 0.12,
  minPosFrac: 0.04,
  maxGrossFrac: 0.65,
  targetSymbolDailyVol: 0.0038,
  minOrderNotional: 500,
  rebalanceDeadbandFrac: 0.012,
  stopLossPct: 0.0042,
  takeProfitPct: 0.008,
  posTrailArmPct: 0.0035,
  posTrailDropPct: 0.0015,
  dailyLossLimitPct: 0.0055,
  dailyProfitArmPct: 0.005,
  dailyProfitTrailPct: 0.0018,
  dailyProfitLockPct: 0.0125,
  openWarmupMin: 5,
  flattenBeforeCloseMin: 8,
  cooldownSec: 1800,
  exitCooldownSec: 900,
  minHoldSec: 900,
  maxDailyEntries: 10,
  minFillsTarget: 12,
  maxSpreadBps: 15,
};

const HALF_SPREAD_BPS = 1.2;
const FEE_BPS = 0.25;

async function main() {
  const symbols = [...DEFAULT_SYMBOLS];
  console.log(`Fetching 5d 5m bars for ${symbols.join(', ')}...`);
  const fetched = new Map();
  for (const sym of symbols) {
    const data = await fetchYahooBars(sym, { interval: '5m', range: '5d' });
    fetched.set(sym, data.bars);
  }

  // Align common timestamps across SPY timeline
  const spyBars = fetched.get('SPY') ?? [];
  if (spyBars.length < 80) {
    throw new Error(`Insufficient SPY 5m bars: ${spyBars.length}`);
  }

  // Group SPY bar times by NY trading day
  const dayBounds = new Map();
  for (const bar of spyBars) {
    const day = formatNyDateKey(new Date(bar.time * 1000));
    const entry = dayBounds.get(day) ?? { start: bar.time, end: bar.time, count: 0 };
    entry.start = Math.min(entry.start, bar.time);
    entry.end = Math.max(entry.end, bar.time);
    entry.count += 1;
    dayBounds.set(day, entry);
  }
  const tradingDays = [...dayBounds.keys()].sort();
  console.log(`Loaded ${tradingDays.length} trading days: ${tradingDays.join(', ')}`);

  let cash = 100000;
  const positions = new Map();
  const state = createDefaultState('deadbeef');
  let totalFills = 0;
  let winningExits = 0;
  let totalExits = 0;
  const dailySplits = [];
  const closeEquities = [100000];

  // Track running index pointers per symbol
  const ptrs = new Map(symbols.map((s) => [s, 0]));

  // Start simulating from day 2 so day 1 acts as multi-day EMA(50) warmup (matching live race warmup)
  const simDays = tradingDays.slice(1);
  for (let dIdx = 0; dIdx < simDays.length; dIdx += 1) {
    const day = simDays[dIdx];
    const bounds = dayBounds.get(day);
    const dayStartEquity =
      cash +
      [...positions.values()].reduce((acc, p) => acc + p.qty * p.markPrice, 0);
    ensureSessionDayState(state, day, dayStartEquity, totalFills);
    let dayFills = 0;

    const daySpyBars = spyBars.filter((b) => formatNyDateKey(new Date(b.time * 1000)) === day);
    const sessionLenMin = Math.max(30, (bounds.end - bounds.start) / 60 + 5);

    for (const spyBar of daySpyBars) {
      const t = spyBar.time;
      const snapshots = new Map();
      for (const sym of symbols) {
        const allBars = fetched.get(sym);
        let idx = ptrs.get(sym);
        while (idx + 1 < allBars.length && allBars[idx + 1].time <= t) {
          idx += 1;
        }
        ptrs.set(sym, idx);
        const hist = allBars.slice(Math.max(0, idx - 120), idx + 1);
        const curBar = allBars[idx];
        snapshots.set(sym, {
          symbol: sym,
          price: curBar.close,
          spreadBps: HALF_SPREAD_BPS * 2,
          sessionStartSec: bounds.start,
          bars: hist,
        });
        const pos = positions.get(sym);
        if (pos) pos.markPrice = curBar.close;
      }

      const equity =
        cash + [...positions.values()].reduce((acc, p) => acc + p.qty * p.markPrice, 0);
      const minutesSinceOpen = (t - bounds.start) / 60;
      const minutesToClose = Math.max(0, (bounds.end - t) / 60 + 5);
      const sessionInfo = {
        minutesSinceOpen,
        minutesToClose,
        progress: Math.min(1, minutesSinceOpen / sessionLenMin),
      };

      const { actions } = evaluateStrategy({
        nowMs: t * 1000,
        equity,
        buyingPower: cash + equity,
        positions,
        snapshots,
        symbols,
        sessionInfo,
        risk: RISK,
        state,
        windowFills: totalFills,
        remainingSessions: simDays.length - dIdx,
      });

      for (const act of actions) {
        const px = snapshots.get(act.symbol).price;
        if (act.side === 'buy') {
          const fillPx = px * (1 + HALF_SPREAD_BPS / 10000);
          const fee = act.notional * (FEE_BPS / 10000);
          const qty = act.notional / fillPx;
          cash -= act.notional + fee;
          positions.set(act.symbol, {
            symbol: act.symbol,
            qty,
            avgEntryPrice: fillPx,
            markPrice: px,
          });
          totalFills += 1;
          dayFills += 1;
        } else if (act.side === 'sell') {
          const pos = positions.get(act.symbol);
          if (!pos) continue;
          const fillPx = px * (1 - HALF_SPREAD_BPS / 10000);
          const proceeds = pos.qty * fillPx;
          const fee = proceeds * (FEE_BPS / 10000);
          const pnl = (fillPx - pos.avgEntryPrice) * pos.qty - fee;
          cash += proceeds - fee;
          positions.delete(act.symbol);
          totalFills += 1;
          dayFills += 1;
          totalExits += 1;
          if (pnl > 0) winningExits += 1;
        }
      }
    }

    const dayEndEquity =
      cash + [...positions.values()].reduce((acc, p) => acc + p.qty * p.markPrice, 0);
    const dayReturn = (dayEndEquity - dayStartEquity) / dayStartEquity;
    dailySplits.push({ day, open: dayStartEquity, close: dayEndEquity, returnPct: dayReturn * 100, fills: dayFills, halt: state.dailyHaltedReason });
    closeEquities.push(dayEndEquity);
  }

  const dailyReturns = dailySplits.map((s) => (s.close - s.open) / s.open);
  const mppm10 = computeMppm(dailyReturns, 0.00016984127, 10, 252);
  const mppm3 = computeMppm(dailyReturns, 0.00016984127, 3, 252);
  const maxDd = computeMaxDrawdown(closeEquities);
  const totalReturnPct = ((closeEquities.at(-1) - 100000) / 100000) * 100;

  console.log('\n=== SteadyPulse 4-Session Intraday Replay ===');
  for (const s of dailySplits) {
    console.log(
      `${s.day} | open=$${s.open.toFixed(2)} close=$${s.close.toFixed(2)} ret=${s.returnPct >= 0 ? '+' : ''}${s.returnPct.toFixed(3)}% fills=${s.fills} halt=${s.halt ?? 'none'}`,
    );
  }
  console.log(
    `SUMMARY | totalRet=${totalReturnPct >= 0 ? '+' : ''}${totalReturnPct.toFixed(3)}% | MPPM(g=10)=${mppm10.toFixed(4)} | MPPM(g=3)=${mppm3.toFixed(4)} | maxDD=${(maxDd * 100).toFixed(3)}% | fills=${totalFills} | winRate=${totalExits ? ((winningExits / totalExits) * 100).toFixed(1) : '0.0'}% (${winningExits}/${totalExits})`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
