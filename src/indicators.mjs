// Pure technical indicator and MPPM(gamma) scoring math utilities.
// Designed for 5-minute intraday US equity bars and daily equity splits.

export function computeSma(values, period) {
  if (!Array.isArray(values) || values.length < period || period <= 0) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i += 1) {
    sum += values[i];
  }
  return sum / period;
}

export function computeEmaSeries(values, period) {
  if (!Array.isArray(values) || values.length === 0 || period <= 0) return [];
  const k = 2 / (period + 1);
  const out = new Array(values.length);
  out[0] = values[0];
  for (let i = 1; i < values.length; i += 1) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function computeEma(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const series = computeEmaSeries(values, period);
  return series[series.length - 1];
}

export function computeStdDev(values, period) {
  if (!Array.isArray(values) || values.length < period || period < 2) return null;
  const mean = computeSma(values, period);
  let sumSq = 0;
  for (let i = values.length - period; i < values.length; i += 1) {
    const diff = values[i] - mean;
    sumSq += diff * diff;
  }
  return Math.sqrt(sumSq / period);
}

/** Wilder smoothed RSI over closing prices. */
export function computeRsi(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length <= period || period <= 0) return null;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i += 1) {
    const delta = closes[i] - closes[i - 1];
    if (delta >= 0) gainSum += delta;
    else lossSum -= delta;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  for (let i = period + 1; i < closes.length; i += 1) {
    const delta = closes[i] - closes[i - 1];
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/** Average True Range over OHLC bars ({ high, low, close }). */
export function computeAtr(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length <= period || period <= 0) return null;
  const trs = [];
  for (let i = 1; i < bars.length; i += 1) {
    const curr = bars[i];
    const prevClose = bars[i - 1].close;
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prevClose),
      Math.abs(curr.low - prevClose),
    );
    trs.push(tr);
  }
  if (trs.length < period) return null;
  let atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trs.length; i += 1) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return atr;
}

/** Intraday Volume-Weighted Average Price from bars since sessionStartSec. */
export function computeSessionVwap(bars, sessionStartSec = 0) {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  let pvSum = 0;
  let volSum = 0;
  for (const bar of bars) {
    if (bar.time < sessionStartSec) continue;
    const typical = (bar.high + bar.low + bar.close) / 3;
    const vol = Math.max(0, Number(bar.volume ?? 0));
    if (vol > 0) {
      pvSum += typical * vol;
      volSum += vol;
    }
  }
  if (volSum <= 0) {
    const sessionBars = bars.filter((b) => b.time >= sessionStartSec);
    if (sessionBars.length === 0) return null;
    return sessionBars.reduce((acc, b) => acc + b.close, 0) / sessionBars.length;
  }
  return pvSum / volSum;
}

/**
 * Estimates daily realized volatility from intraday 5-minute log returns.
 * Assumes 78 five-minute bars per standard 6.5-hour NYSE session.
 */
export function computeEstimatedDailyVol(closes, lookback = 24, barsPerDay = 78) {
  if (!Array.isArray(closes) || closes.length < lookback + 1) return null;
  const start = closes.length - lookback;
  const logReturns = [];
  for (let i = start; i < closes.length; i += 1) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      logReturns.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (logReturns.length < 4) return null;
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  let varSum = 0;
  for (const r of logReturns) {
    varSum += (r - mean) ** 2;
  }
  const barVol = Math.sqrt(varSum / (logReturns.length - 1));
  return barVol * Math.sqrt(barsPerDay);
}

/**
 * Exact Goetzmann-Ingersoll-Spiegel-Welch (2007) annualized MPPM(gamma):
 *   MPPM(gamma) = (periodsPerYear / (1 - gamma)) * ln((1 / T) * sum(((1 + r_t) / (1 + rf_t))^(1 - gamma)))
 */
export function computeMppm(dailyReturns, dailyRf = 0.00016984127, gamma = 10, periodsPerYear = 252) {
  if (!Array.isArray(dailyReturns) || dailyReturns.length === 0) return 0;
  const rfList = Array.isArray(dailyRf)
    ? dailyRf
    : new Array(dailyReturns.length).fill(dailyRf);
  const exponent = 1 - gamma;
  let sumG = 0;
  for (let i = 0; i < dailyReturns.length; i += 1) {
    const r = dailyReturns[i];
    const rf = rfList[i] ?? 0.00016984127;
    if (1 + r <= 0) return -100;
    const ratio = (1 + r) / (1 + rf);
    sumG += ratio ** exponent;
  }
  const avgG = sumG / dailyReturns.length;
  if (!(avgG > 0) || !Number.isFinite(avgG)) return -100;
  return (periodsPerYear / exponent) * Math.log(avgG);
}

export function computeMaxDrawdown(equitySeries) {
  if (!Array.isArray(equitySeries) || equitySeries.length === 0) return 0;
  let peak = equitySeries[0];
  let maxDd = 0;
  for (const eq of equitySeries) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}
