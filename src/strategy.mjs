// SteadyPulse Equities — Ultra-Low-Volatility US Equities Strategy Engine for MPPM(gamma = 10).
// Pure deterministic decision logic: takes market snapshots, current account/positions,
// NYSE session timing, and persistent risk state, returning strictly-sized US stock orders.

import {
  computeAtr,
  computeEma,
  computeEstimatedDailyVol,
  computeRsi,
  computeSessionVwap,
  computeStdDev,
} from './indicators.mjs';

export function formatNyDateKey(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(date);
}

/**
 * Computes per-symbol intraday features from 5-minute OHLCV bars + live price.
 */
export function extractSymbolFeatures(snapshot) {
  const bars = snapshot?.bars ?? [];
  const price = snapshot?.price;
  if (!(price > 0)) return null;

  const closes = bars.map((b) => b.close);
  if (closes.length === 0 || Math.abs(closes[closes.length - 1] - price) / price > 0.0001) {
    closes.push(price);
  }

  const ema9 = computeEma(closes, 9);
  const ema20 = computeEma(closes, 20);
  const ema50 = computeEma(closes, 50);
  const std20 = computeStdDev(closes, 20);
  const rsi14 = computeRsi(closes, 14);
  const atr14 = computeAtr(bars, 14);
  const vwap = computeSessionVwap(bars, snapshot.sessionStartSec || 0);
  const estDailyVol = computeEstimatedDailyVol(closes, 24, 78);

  const zEma20 = ema20 && std20 && std20 > 1e-8 ? (price - ema20) / std20 : 0;
  const vwapDevPct = vwap && vwap > 0 ? (price - vwap) / vwap : 0;
  const trendSpread = ema20 && ema50 && ema50 > 0 ? (ema20 - ema50) / ema50 : 0;
  const atrPct = atr14 && price > 0 ? atr14 / price : 0.0025;
  const recent3 = closes.slice(-4);
  const lastReturn =
    recent3.length >= 2 && recent3[recent3.length - 2] > 0
      ? (recent3[recent3.length - 1] - recent3[recent3.length - 2]) / recent3[recent3.length - 2]
      : 0;
  const ema9Prev = closes.length >= 11 ? computeEma(closes.slice(0, -1), 9) : ema9;
  const ema9Slope = ema9 && ema9Prev && ema9Prev > 0 ? (ema9 - ema9Prev) / ema9Prev : 0;
  const barCount = closes.length;

  return {
    symbol: snapshot.symbol,
    price,
    spreadBps: snapshot.spreadBps,
    barCount,
    ema9,
    ema9Slope,
    ema20,
    ema50,
    std20,
    rsi14,
    atr14,
    atrPct,
    vwap,
    vwapDevPct,
    zEma20,
    trendSpread,
    estDailyVol: estDailyVol ?? Math.max(0.008, atrPct * Math.sqrt(78)),
    lastReturn,
  };
}

/**
 * Evaluates broad US equity market regime using SPY intraday structure.
 */
export function evaluateMarketRegime(spyFeatures) {
  if (!spyFeatures || spyFeatures.barCount < 20) {
    return { state: 'neutral', riskScale: 0.75, reason: 'insufficient_spy_history' };
  }
  const { trendSpread, zEma20, estDailyVol, rsi14 } = spyFeatures;

  // Risk-off protection: steep intraday selloff or extreme volatility spike.
  if (zEma20 < -2.3 || trendSpread < -0.006 || estDailyVol > 0.026) {
    return { state: 'risk_off', riskScale: 0.0, reason: 'spy_stress_or_vol_spike' };
  }
  if (trendSpread > 0.0005 && (rsi14 == null || rsi14 < 72) && estDailyVol < 0.016) {
    return { state: 'constructive', riskScale: 1.0, reason: 'calm_uptrend' };
  }
  if (trendSpread > -0.0025 && zEma20 > -1.8) {
    return { state: 'neutral', riskScale: 0.7, reason: 'range_bound' };
  }
  return { state: 'cautious', riskScale: 0.35, reason: 'soft_tape' };
}

/**
 * Inverse-volatility target weight bounded strictly for MPPM(gamma=10).
 */
export function computeVolScaledFraction(features, risk, regimeScale) {
  const dailyVol = Math.max(0.006, features.estDailyVol || 0.012);
  const rawFrac = (risk.targetSymbolDailyVol / dailyVol) * regimeScale;
  return Math.min(risk.maxPosFrac, Math.max(risk.minPosFrac, rawFrac));
}

/**
 * Pure portfolio decision step.
 * Returns { actions: Array<OrderIntent>, diagnostics, statePatch } without mutating external I/O.
 */
export function evaluateStrategy({
  nowMs,
  equity,
  buyingPower,
  positions,
  snapshots,
  symbols,
  sessionInfo,
  risk,
  state,
  windowFills = 0,
  remainingSessions = 1,
}) {
  const actions = [];
  const notes = [];
  const nowSec = Math.floor(nowMs / 1000);

  const dayOpenEquity = state.dayOpenEquity > 0 ? state.dayOpenEquity : equity;
  const dailyReturn = dayOpenEquity > 0 ? (equity - dayOpenEquity) / dayOpenEquity : 0;

  if (dailyReturn > state.dayPeakReturn) {
    state.dayPeakReturn = dailyReturn;
  }
  if (dailyReturn >= risk.dailyProfitArmPct) {
    state.dailyProfitArmed = true;
  }

  // 1. Portfolio-level hard risk checks (MPPM gamma=10 tail protection)
  let flattenAllReason = null;
  if (sessionInfo.minutesToClose <= risk.flattenBeforeCloseMin) {
    flattenAllReason = `eod_flatten_${sessionInfo.minutesToClose.toFixed(1)}m`;
  } else if (dailyReturn <= -risk.dailyLossLimitPct) {
    state.dailyHaltedReason = `daily_loss_limit_${(dailyReturn * 100).toFixed(2)}pct`;
    flattenAllReason = state.dailyHaltedReason;
  } else if (dailyReturn >= risk.dailyProfitLockPct) {
    state.dailyHaltedReason = `daily_profit_target_${(dailyReturn * 100).toFixed(2)}pct`;
    flattenAllReason = state.dailyHaltedReason;
  } else if (
    state.dailyProfitArmed &&
    dailyReturn <= Math.max(0.001, state.dayPeakReturn - risk.dailyProfitTrailPct)
  ) {
    state.dailyHaltedReason = `daily_profit_ratchet_peak_${(state.dayPeakReturn * 100).toFixed(2)}pct`;
    flattenAllReason = state.dailyHaltedReason;
  } else if (state.dailyHaltedReason) {
    flattenAllReason = state.dailyHaltedReason;
  }

  const featureMap = new Map();
  for (const [sym, snap] of snapshots.entries()) {
    const feat = extractSymbolFeatures(snap);
    if (feat) featureMap.set(sym, feat);
  }
  const regime = evaluateMarketRegime(featureMap.get('SPY'));

  // Helper to create a full flatten sell intent for an existing long position.
  const queueFullExit = (symbol, pos, price, reason, cooldownSec = risk.exitCooldownSec ?? 900) => {
    if (!(pos.qty > 0)) return;
    actions.push({
      symbol,
      side: 'sell',
      qty: pos.qty,
      notional: null,
      estNotional: pos.qty * price,
      reason,
    });
    delete state.positionPeaks[symbol];
    if (state.positionOpenedAt) delete state.positionOpenedAt[symbol];
    if (cooldownSec > 0) {
      state.symbolCooldownUntil[symbol] = Math.max(
        Number(state.symbolCooldownUntil[symbol] ?? 0),
        nowSec + cooldownSec,
      );
    }
  };

  if (flattenAllReason) {
    for (const [sym, pos] of positions.entries()) {
      if (pos.qty > 0) {
        const price = featureMap.get(sym)?.price ?? pos.markPrice ?? pos.avgEntryPrice ?? 1;
        queueFullExit(sym, pos, price, flattenAllReason);
      }
    }
    return {
      actions,
      diagnostics: {
        dailyReturn,
        dayPeakReturn: state.dayPeakReturn,
        regime,
        haltedReason: flattenAllReason,
        grossFrac: 0,
        notes,
      },
    };
  }

  // 2. Manage existing open positions first (hard stop, trailing profit lock, mean-reversion exit)
  let grossLongValue = 0;
  const exitingSymbols = new Set();

  for (const [sym, pos] of positions.entries()) {
    if (!(pos.qty > 0)) {
      delete state.positionPeaks[sym];
      if (state.positionOpenedAt) delete state.positionOpenedAt[sym];
      continue;
    }
    const feat = featureMap.get(sym);
    const price = feat?.price ?? pos.markPrice ?? pos.avgEntryPrice;
    if (!(price > 0)) continue;

    if (!state.positionOpenedAt) state.positionOpenedAt = {};
    if (!state.positionOpenedAt[sym]) state.positionOpenedAt[sym] = nowSec;
    const heldSec = Math.max(0, nowSec - Number(state.positionOpenedAt[sym]));
    const minHoldSec = Number(risk.minHoldSec ?? 900);

    const avgEntry = pos.avgEntryPrice > 0 ? pos.avgEntryPrice : price;
    const unrealizedPct = (price - avgEntry) / avgEntry;
    const prevPeak = Number(state.positionPeaks[sym] ?? unrealizedPct);
    const peakPct = Math.max(prevPeak, unrealizedPct);
    state.positionPeaks[sym] = peakPct;

    const dynamicStop = feat ? Math.min(risk.stopLossPct, Math.max(0.0026, feat.atrPct * 2.0)) : risk.stopLossPct;

    let exitReason = null;
    let exitCooldown = risk.exitCooldownSec ?? 900;
    if (unrealizedPct <= -dynamicStop) {
      exitReason = `hard_stop_${(unrealizedPct * 100).toFixed(2)}pct`;
      exitCooldown = risk.cooldownSec;
    } else if (unrealizedPct >= risk.takeProfitPct) {
      exitReason = `take_profit_${(unrealizedPct * 100).toFixed(2)}pct`;
    } else if (heldSec >= minHoldSec && peakPct >= risk.posTrailArmPct && unrealizedPct <= peakPct - risk.posTrailDropPct) {
      exitReason = `pos_trailing_lock_peak_${(peakPct * 100).toFixed(2)}pct`;
    } else if (feat && feat.barCount >= 20) {
      // Mean-reversion profit realization once position has seasoned and extended above EMA20.
      if (heldSec >= minHoldSec && unrealizedPct >= 0.0028 && feat.zEma20 >= 1.15 && (feat.rsi14 == null || feat.rsi14 >= 64)) {
        exitReason = `mean_reversion_exit_z${feat.zEma20.toFixed(2)}`;
      } else if (feat.trendSpread < -0.0045 && feat.zEma20 < -1.5 && unrealizedPct < -0.0012) {
        exitReason = `trend_breakdown_exit`;
        exitCooldown = risk.cooldownSec;
      } else if (regime.state === 'risk_off' && unrealizedPct < 0.0012) {
        exitReason = `regime_risk_off_exit`;
        exitCooldown = risk.cooldownSec;
      }
    }

    if (exitReason) {
      queueFullExit(sym, pos, price, exitReason, exitCooldown);
      exitingSymbols.add(sym);
    } else {
      grossLongValue += pos.qty * price;
    }
  }

  // 3. Evaluate new entries (skip during opening warmup, risk-off, daily entry cap, or pre-close)
  const maxDailyEntries = Number(risk.maxDailyEntries ?? 10);
  const currentDayEntries = Number(state.dayEntriesCount ?? 0);
  const canOpenNew =
    sessionInfo.minutesSinceOpen >= risk.openWarmupMin &&
    sessionInfo.minutesToClose > risk.flattenBeforeCloseMin + 20 &&
    regime.riskScale > 0 &&
    currentDayEntries < maxDailyEntries;

  if (!canOpenNew) {
    notes.push(
      `entries_paused:open=${sessionInfo.minutesSinceOpen.toFixed(1)}m,close=${sessionInfo.minutesToClose.toFixed(1)}m,regime=${regime.state},dayEntries=${currentDayEntries}/${maxDailyEntries}`,
    );
    return {
      actions,
      diagnostics: {
        dailyReturn,
        dayPeakReturn: state.dayPeakReturn,
        regime,
        haltedReason: null,
        grossFrac: equity > 0 ? grossLongValue / equity : 0,
        notes,
      },
    };
  }

  const maxGrossNotional = equity * risk.maxGrossFrac;
  let availableGross = Math.max(0, maxGrossNotional - grossLongValue);
  let availableCash = Math.max(0, Math.min(buyingPower * 0.85, equity - grossLongValue));

  // Score candidate symbols for entry
  const candidates = [];
  for (const sym of symbols) {
    if (exitingSymbols.has(sym)) continue;
    const pos = positions.get(sym);
    if (pos && pos.qty > 0) continue; // Keep single clean entry per symbol to control turnover & stops

    const cooldownUntil = Number(state.symbolCooldownUntil[sym] ?? 0);
    if (cooldownUntil > nowSec) continue;

    const feat = featureMap.get(sym);
    if (!feat || feat.barCount < 20) continue;
    if (feat.spreadBps !== null && feat.spreadBps > risk.maxSpreadBps) continue;

    const trendHealthy = feat.trendSpread >= -0.0018;
    const trendStrong = feat.trendSpread >= 0.0008;
    const rsi = feat.rsi14 ?? 50;

    // Setup A: High-conviction trend-filtered pullback dip with stabilizing bar return
    const isPullbackDip =
      trendHealthy &&
      feat.zEma20 <= -0.85 &&
      feat.zEma20 >= -2.1 &&
      rsi >= 28 &&
      rsi <= 44 &&
      feat.lastReturn >= -0.0008;

    // Setup B: Calm low-volatility trend continuation with positive short EMA slope
    const isCalmTrend =
      regime.state === 'constructive' &&
      trendStrong &&
      feat.ema9Slope >= 0 &&
      feat.zEma20 >= -0.15 &&
      feat.zEma20 <= 0.75 &&
      feat.vwapDevPct >= -0.0025 &&
      feat.vwapDevPct <= 0.0035 &&
      rsi >= 49 &&
      rsi <= 63 &&
      feat.estDailyVol <= 0.017;

    if (isPullbackDip) {
      const score = 1.3 + Math.min(1.0, Math.abs(feat.zEma20) * 0.5) + (feat.trendSpread > 0 ? 0.35 : 0);
      candidates.push({ sym, feat, setup: 'pullback_reversion', score });
    } else if (isCalmTrend) {
      const score = 0.95 + Math.min(0.65, feat.trendSpread * 120) - Math.abs(feat.zEma20) * 0.2;
      candidates.push({ sym, feat, setup: 'calm_trend', score });
    }
  }

  // Activity compliance pacing: ensure smooth progress toward window_fills >= 10 across remaining sessions
  const fillsNeeded = Math.max(0, risk.minFillsTarget - windowFills);
  const sessionFillsDone = Math.max(0, windowFills - Number(state.dayFillsBaseline ?? 0));
  const dailyFillQuota = Math.ceil(fillsNeeded / Math.max(1, remainingSessions));
  const needsPacingProbe =
    candidates.length === 0 &&
    grossLongValue === 0 &&
    fillsNeeded > 0 &&
    sessionFillsDone < dailyFillQuota &&
    sessionInfo.progress >= 0.35 &&
    sessionInfo.minutesToClose > risk.flattenBeforeCloseMin + 25 &&
    regime.state !== 'risk_off';

  if (needsPacingProbe) {
    // Pick the calmest, highest-trend liquid index ETF or blue chip for a light probe.
    const fallbackPool = symbols
      .filter((sym) => !exitingSymbols.has(sym) && !(positions.get(sym)?.qty > 0))
      .filter((sym) => Number(state.symbolCooldownUntil[sym] ?? 0) <= nowSec)
      .map((sym) => featureMap.get(sym))
      .filter((f) => f && f.barCount >= 20 && f.zEma20 > -1.8 && f.zEma20 < 1.3)
      .sort((a, b) => a.estDailyVol - b.estDailyVol);

    if (fallbackPool.length > 0) {
      const pick = fallbackPool[0];
      candidates.push({
        sym: pick.symbol,
        feat: pick,
        setup: 'pacing_liquidity_probe',
        score: 0.5,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  // Cap concurrent new entries per tick to at most 2 and respect daily entry budget
  let openedThisTick = 0;
  for (const cand of candidates) {
    if (openedThisTick >= 2) break;
    if ((state.dayEntriesCount ?? 0) >= maxDailyEntries) break;
    if (availableGross < risk.minOrderNotional || availableCash < risk.minOrderNotional) break;

    const scale = cand.setup === 'pacing_liquidity_probe' ? 0.5 : regime.riskScale;
    const targetFrac = computeVolScaledFraction(cand.feat, risk, scale);
    const targetNotional = Math.min(equity * targetFrac, availableGross, availableCash);
    if (targetNotional < risk.minOrderNotional) continue;

    actions.push({
      symbol: cand.sym,
      side: 'buy',
      qty: null,
      notional: targetNotional,
      estNotional: targetNotional,
      reason: `${cand.setup}_z${cand.feat.zEma20.toFixed(2)}_vol${(cand.feat.estDailyVol * 100).toFixed(2)}pct`,
    });

    if (!state.positionOpenedAt) state.positionOpenedAt = {};
    state.positionOpenedAt[cand.sym] = nowSec;
    state.dayEntriesCount = (state.dayEntriesCount ?? 0) + 1;

    availableGross -= targetNotional;
    availableCash -= targetNotional;
    grossLongValue += targetNotional;
    openedThisTick += 1;
  }

  return {
    actions,
    diagnostics: {
      dailyReturn,
      dayPeakReturn: state.dayPeakReturn,
      regime,
      haltedReason: null,
      grossFrac: equity > 0 ? grossLongValue / equity : 0,
      notes,
    },
  };
}
