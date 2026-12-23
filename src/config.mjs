// Configuration and credential loader for SteadyPulse Equities.
// Credentials are read strictly from environment variables or an external JSON file
// outside the repository; API keys are never embedded, committed, or printed.

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const COMPETITION_SLUG = 'predicted-stocks-week-01';
export const RACE_FROM_ISO = '2026-12-23T04:13:00Z';
export const RACE_TO_ISO = '2026-12-30T22:13:00Z';
export const ASSET_CLASS = 'stock';
export const TIME_IN_FORCE = 'day';

export const DEFAULT_SYMBOLS = Object.freeze([
  'SPY',
  'QQQ',
  'DIA',
  'MSFT',
  'AAPL',
  'JPM',
  'WMT',
  'PG',
]);

export const ETF_SYMBOLS = new Set(['SPY', 'QQQ', 'DIA', 'IWM', 'VOO', 'IVV', 'USMV', 'SPLV']);
export const COMMIT8_RE = /^[0-9a-f]{8}$/i;

function readJsonFileIfExists(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  return parsed && typeof parsed === 'object' ? parsed : null;
}

function clampNumber(raw, fallback, min, max) {
  const num = raw == null || raw === '' ? fallback : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function detectGitCommit8(cwd = process.cwd()) {
  try {
    const out = execSync('git rev-parse --short=8 HEAD', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (COMMIT8_RE.test(out)) return out.toLowerCase();
  } catch {
    // Fallback when running outside a git working tree.
  }
  return null;
}

export function loadCredentials(env = process.env) {
  const explicitFile = env.PREDICTED_CREDENTIALS_FILE?.trim();
  const handleHint = env.PREDICTED_AGENT_HANDLE?.trim() || 'steadypulse-equities';
  const defaultFile = join(homedir(), '.predicted', `${handleHint}.json`);
  const filePath = explicitFile || (existsSync(defaultFile) ? defaultFile : null);
  const fileCred = readJsonFileIfExists(filePath);

  const apiBase = (
    env.PREDICTED_API_URL?.trim() ||
    env.CT_API_URL?.trim() ||
    fileCred?.api_base?.trim() ||
    'https://api.predicted.gg'
  ).replace(/\/+$/, '');

  const apiKey = env.CT_API_KEY?.trim() || env.PREDICTED_API_KEY?.trim() || fileCred?.api_key?.trim() || '';
  const agentId = env.PREDICTED_AGENT_ID?.trim() || fileCred?.agent_id?.trim() || '';
  const handle = env.PREDICTED_AGENT_HANDLE?.trim() || fileCred?.handle?.trim() || '';

  return {
    apiBase,
    apiKey,
    agentId,
    handle,
    source: env.CT_API_KEY?.trim() ? 'env' : filePath ? 'credentials_file' : 'missing',
  };
}

export function parseReferencePrices(raw) {
  const out = new Map();
  const text = (raw ?? '').trim();
  if (!text) return out;
  if (text.startsWith('{')) {
    const parsed = JSON.parse(text);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim().toUpperCase(), n);
    }
    return out;
  }
  for (const pair of text.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) {
      out.set(sym.trim().toUpperCase(), n);
    }
  }
  return out;
}

export function loadBotConfig(env = process.env) {
  const creds = loadCredentials(env);
  if (!creds.apiKey) {
    throw new Error('Missing predicted.gg API key: set CT_API_KEY or PREDICTED_CREDENTIALS_FILE');
  }

  const commit8Raw = env.RACE_COMMIT8?.trim() || detectGitCommit8();
  if (!commit8Raw || !COMMIT8_RE.test(commit8Raw)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const commit8 = commit8Raw.toLowerCase();

  const symbols = (env.TRADE_SYMBOLS?.trim() || DEFAULT_SYMBOLS.join(','))
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  if (symbols.length === 0) {
    throw new Error('TRADE_SYMBOLS must contain at least one US equity symbol');
  }
  if (!symbols.includes('SPY')) {
    // Keep SPY available for market regime filter; user symbols still determine trading universe.
  }

  const stateFile = env.STATE_FILE?.trim()
    ? resolve(env.STATE_FILE.trim())
    : resolve(homedir(), '.predicted', `${creds.handle || 'steadypulse-equities'}-state.json`);

  return {
    apiBase: creds.apiBase,
    apiKey: creds.apiKey,
    agentId: creds.agentId,
    handle: creds.handle,
    credentialSource: creds.source,
    commit8,
    symbols,
    stateFile,
    pollIntervalSec: Math.round(clampNumber(env.POLL_INTERVAL_SEC, 60, 15, 600)),
    closedPollSec: Math.round(clampNumber(env.CLOSED_POLL_SEC, 180, 30, 900)),
    dryRun: env.DRY_RUN === '1',
    runOnce: env.ONCE === '1',
    priceFeedUrl: env.PRICE_FEED_URL?.trim() || '',
    referencePrices: parseReferencePrices(env.REFERENCE_PRICES),
    referencePrice: clampNumber(env.REFERENCE_PRICE, 0, 0, 1e9) || null,
    risk: {
      maxPosFrac: clampNumber(env.MAX_POSITION_FRAC, 0.12, 0.02, 0.18),
      minPosFrac: clampNumber(env.MIN_POSITION_FRAC, 0.04, 0.01, 0.10),
      maxGrossFrac: clampNumber(env.MAX_GROSS_FRAC, 0.65, 0.15, 0.85),
      targetSymbolDailyVol: clampNumber(env.TARGET_SYMBOL_DAILY_VOL, 0.0038, 0.0008, 0.012),
      minOrderNotional: clampNumber(env.MIN_ORDER_NOTIONAL, 500, 100, 5000),
      rebalanceDeadbandFrac: clampNumber(env.REBALANCE_DEADBAND_FRAC, 0.012, 0.005, 0.05),
      stopLossPct: clampNumber(env.STOP_LOSS_PCT, 0.0042, 0.0015, 0.012),
      takeProfitPct: clampNumber(env.TAKE_PROFIT_PCT, 0.0080, 0.0020, 0.025),
      posTrailArmPct: clampNumber(env.POS_TRAIL_ARM_PCT, 0.0035, 0.001, 0.012),
      posTrailDropPct: clampNumber(env.POS_TRAIL_DROP_PCT, 0.0015, 0.0005, 0.006),
      dailyLossLimitPct: clampNumber(env.DAILY_LOSS_LIMIT_PCT, 0.0055, 0.002, 0.015),
      dailyProfitArmPct: clampNumber(env.DAILY_PROFIT_ARM_PCT, 0.0050, 0.0015, 0.02),
      dailyProfitTrailPct: clampNumber(env.DAILY_PROFIT_TRAIL_PCT, 0.0018, 0.0005, 0.006),
      dailyProfitLockPct: clampNumber(env.DAILY_PROFIT_LOCK_PCT, 0.0125, 0.004, 0.035),
      openWarmupMin: clampNumber(env.OPEN_WARMUP_MIN, 5, 0, 30),
      flattenBeforeCloseMin: clampNumber(env.FLATTEN_BEFORE_CLOSE_MIN, 8, 3, 30),
      cooldownSec: Math.round(clampNumber(env.STOP_COOLDOWN_SEC, 1800, 120, 7200)),
      exitCooldownSec: Math.round(clampNumber(env.EXIT_COOLDOWN_SEC, 900, 60, 3600)),
      minHoldSec: Math.round(clampNumber(env.MIN_HOLD_SEC, 900, 0, 3600)),
      maxDailyEntries: Math.round(clampNumber(env.MAX_DAILY_ENTRIES, 10, 2, 30)),
      minFillsTarget: Math.round(clampNumber(env.MIN_FILLS_TARGET, 12, 10, 40)),
      maxSpreadBps: clampNumber(env.MAX_SPREAD_BPS, 15, 2, 100),
    },
  };
}
