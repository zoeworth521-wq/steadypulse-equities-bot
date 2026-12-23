// Atomic JSON state persistence for monotonic mf1.<commit8>.<n> sequence numbers,
// daily equity high-water marks, daily risk halts, and per-symbol stop cooldowns.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function createDefaultState(commit8) {
  return {
    version: 1,
    commit8,
    seq: 0,
    dayKey: null,
    dayOpenEquity: null,
    dayPeakReturn: 0,
    dailyProfitArmed: false,
    dailyHaltedReason: null,
    dayFillsBaseline: 0,
    dayEntriesCount: 0,
    symbolCooldownUntil: {},
    positionPeaks: {},
    positionOpenedAt: {},
    lastUpdatedAt: null,
  };
}

export function loadState(stateFile, commit8) {
  const base = createDefaultState(commit8);
  if (!stateFile || !existsSync(stateFile)) return base;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return base;
    return {
      ...base,
      ...parsed,
      commit8,
      seq: Number.isInteger(parsed.seq) && parsed.seq >= 0 ? parsed.seq : 0,
      symbolCooldownUntil:
        parsed.symbolCooldownUntil && typeof parsed.symbolCooldownUntil === 'object'
          ? parsed.symbolCooldownUntil
          : {},
      positionPeaks:
        parsed.positionPeaks && typeof parsed.positionPeaks === 'object'
          ? parsed.positionPeaks
          : {},
      positionOpenedAt:
        parsed.positionOpenedAt && typeof parsed.positionOpenedAt === 'object'
          ? parsed.positionOpenedAt
          : {},
      dayEntriesCount: Number.isInteger(parsed.dayEntriesCount) && parsed.dayEntriesCount >= 0 ? parsed.dayEntriesCount : 0,
    };
  } catch {
    return base;
  }
}

export function saveState(stateFile, state) {
  if (!stateFile) return;
  mkdirSync(dirname(stateFile), { recursive: true });
  state.lastUpdatedAt = new Date().toISOString();
  const tmpFile = `${stateFile}.tmp`;
  writeFileSync(tmpFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmpFile, stateFile);
}

/**
 * Scans existing predicted.gg orders and advances state.seq so client_order_id
 * never collides with a previously accepted order after restarts or reinstalls.
 */
export function syncSeqFromOrders(state, ordersList, commit8) {
  const prefix = `mf1.${commit8.toLowerCase()}.`;
  let maxSeq = state.seq;
  for (const item of ordersList ?? []) {
    const cid = String(item?.client_order_id ?? '');
    if (cid.startsWith(prefix)) {
      const n = Number(cid.slice(prefix.length));
      if (Number.isInteger(n) && n > maxSeq) {
        maxSeq = n;
      }
    }
  }
  state.seq = maxSeq;
  return maxSeq;
}

/**
 * Resets per-session trackers when entering a new NYSE trading date (America/New_York YYYY-MM-DD).
 */
export function ensureSessionDayState(state, nyDayKey, equity, totalWindowFills = 0) {
  if (state.dayKey !== nyDayKey) {
    state.dayKey = nyDayKey;
    state.dayOpenEquity = equity;
    state.dayPeakReturn = 0;
    state.dailyProfitArmed = false;
    state.dailyHaltedReason = null;
    state.dayFillsBaseline = totalWindowFills;
    state.dayEntriesCount = 0;
    state.symbolCooldownUntil = {};
    state.positionOpenedAt = {};
  } else if (!(state.dayOpenEquity > 0)) {
    state.dayOpenEquity = equity;
  }
}

export function nextClientOrderId(state, commit8) {
  state.seq += 1;
  return `mf1.${commit8.toLowerCase()}.${state.seq}`;
}
