// Live US equities trading daemon for SteadyPulse Equities (predicted-stocks-week-01).
// Tracks official NYSE regular session hours via GET /v1/clock (automatically handling
// Dec 24 early close at 13:00 ET and Dec 25 holiday), runs the MPPM(gamma=10) strategy engine,
// and tags 100% of live stock race orders with client_order_id = mf1.<commit8>.<n>.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ASSET_CLASS, TIME_IN_FORCE, loadBotConfig } from './config.mjs';
import { MarketDataProvider } from './market-data.mjs';
import { PredictedClient } from './predicted-client.mjs';
import {
  ensureSessionDayState,
  loadState,
  nextClientOrderId,
  saveState,
  syncSeqFromOrders,
} from './state-store.mjs';
import { evaluateStrategy, formatNyDateKey } from './strategy.mjs';

const RACE_SESSIONS_NY = ['2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30'];

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function countRemainingSessions(nyDayKey) {
  const remaining = RACE_SESSIONS_NY.filter((d) => d >= nyDayKey).length;
  return Math.max(1, remaining);
}

/**
 * Parses predicted.gg GET /v1/clock response for the US stock session.
 */
export function parseStockSession(clockDoc, nowMs = Date.now()) {
  const stock = (clockDoc?.classes ?? []).find((c) => c.asset_class === 'stock');
  if (!stock) {
    return {
      isRegularOpen: false,
      session: 'unknown',
      nextOpenMs: null,
      nextCloseMs: null,
      minutesSinceOpen: 0,
      minutesToClose: 0,
      progress: 0,
    };
  }

  const isRegularOpen = Boolean(
    stock.open && stock.session === 'regular' && stock.takes_market_orders,
  );
  const nextOpenMs = stock.next_open ? Date.parse(stock.next_open) : null;
  const nextCloseMs = stock.next_close ? Date.parse(stock.next_close) : null;

  let minutesToClose = 0;
  let minutesSinceOpen = 0;
  let progress = 0;

  if (isRegularOpen && Number.isFinite(nextCloseMs)) {
    minutesToClose = Math.max(0, (nextCloseMs - nowMs) / 60000);
    // Regular NYSE open is 09:30 America/New_York; early close Dec 24 is 210 min, standard is 390 min.
    const nyDay = formatNyDateKey(new Date(nowMs));
    const totalSessionMin = nyDay === '2026-12-24' ? 210 : 390;
    const estOpenMs = nextCloseMs - totalSessionMin * 60000;
    minutesSinceOpen = Math.max(0, (nowMs - estOpenMs) / 60000);
    progress = Math.min(1, Math.max(0, minutesSinceOpen / totalSessionMin));
  }

  return {
    isRegularOpen,
    session: stock.session ?? 'unknown',
    nextOpenMs: Number.isFinite(nextOpenMs) ? nextOpenMs : null,
    nextCloseMs: Number.isFinite(nextCloseMs) ? nextCloseMs : null,
    minutesSinceOpen,
    minutesToClose,
    progress,
  };
}

export function mapPositions(posDoc) {
  const out = new Map();
  for (const item of posDoc?.items ?? []) {
    if (item.asset_class && item.asset_class !== ASSET_CLASS) continue;
    const qty = Number(item.qty ?? 0);
    if (!Number.isFinite(qty) || qty === 0) continue;
    const avgCost = Number(item.avg_cost ?? item.avg_entry_price ?? 0);
    const derivedAvg =
      !(avgCost > 0) && item.cost_basis != null && Math.abs(qty) > 0
        ? Math.abs(Number(item.cost_basis) / qty)
        : avgCost;
    const openedAtSec = item.opened_at ? Math.floor(Date.parse(item.opened_at) / 1000) : null;
    out.set(String(item.symbol).toUpperCase(), {
      symbol: String(item.symbol).toUpperCase(),
      qty,
      avgEntryPrice: Number.isFinite(derivedAvg) && derivedAvg > 0 ? derivedAvg : null,
      markPrice: item.mark_price != null ? Number(item.mark_price) : null,
      openedAtSec: Number.isFinite(openedAtSec) ? openedAtSec : null,
    });
  }
  return out;
}

export async function runTick({ config, client, marketData, state, logger = console }) {
  const nowMs = Date.now();
  const isoNow = new Date(nowMs).toISOString();
  const clockDoc = await client.getClock();
  const sessionInfo = parseStockSession(clockDoc, nowMs);

  if (!sessionInfo.isRegularOpen) {
    const nextOpenIso = sessionInfo.nextOpenMs ? new Date(sessionInfo.nextOpenMs).toISOString() : 'unknown';
    logger.log(
      `[${isoNow}] NYSE stock session=${sessionInfo.session} (regular closed); next_open=${nextOpenIso}`,
    );
    return { traded: false, sessionInfo, actions: [] };
  }

  const [account, posDoc, windowDoc] = await Promise.all([
    client.getAccount(),
    client.getPositions(),
    config.handle
      ? client.getAgentWindow(config.handle).catch(() => null)
      : Promise.resolve(null),
  ]);

  const equity = Number(account?.equity ?? 0);
  const buyingPower = Number(account?.buying_power ?? equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity is unavailable or non-positive');
  }

  const windowFills = Number(windowDoc?.gates?.window_fills ?? 0);
  const nyDayKey = formatNyDateKey(new Date(nowMs));
  ensureSessionDayState(state, nyDayKey, equity, windowFills);

  const positions = mapPositions(posDoc);
  for (const [sym, pos] of positions.entries()) {
    if (pos.openedAtSec && !state.positionOpenedAt[sym]) {
      state.positionOpenedAt[sym] = pos.openedAtSec;
    }
  }
  const fetchSymbols = [...new Set(['SPY', ...config.symbols, ...positions.keys()])];
  const snapshots = await marketData.fetchUniverse(fetchSymbols, positions);

  const { actions, diagnostics } = evaluateStrategy({
    nowMs,
    equity,
    buyingPower,
    positions,
    snapshots,
    symbols: config.symbols,
    sessionInfo,
    risk: config.risk,
    state,
    windowFills,
    remainingSessions: countRemainingSessions(nyDayKey),
  });

  logger.log(
    `[${isoNow}] tick day=${nyDayKey} eq=$${equity.toFixed(2)} dayRet=${(diagnostics.dailyReturn * 100).toFixed(3)}% ` +
      `peak=${(diagnostics.dayPeakReturn * 100).toFixed(3)}% regime=${diagnostics.regime.state} ` +
      `gross=${(diagnostics.grossFrac * 100).toFixed(1)}% pos=${positions.size} fills=${windowFills} ` +
      `toClose=${sessionInfo.minutesToClose.toFixed(1)}m intents=${actions.length}` +
      (diagnostics.haltedReason ? ` halt=${diagnostics.haltedReason}` : ''),
  );

  for (const intent of actions) {
    if (config.dryRun) {
      logger.log(
        `[${isoNow}] [DRY_RUN] ${intent.side.toUpperCase()} ${intent.symbol} ` +
          `est=$${intent.estNotional.toFixed(2)} reason=${intent.reason}`,
      );
      continue;
    }

    const clientOrderId = nextClientOrderId(state, config.commit8);
    saveState(config.stateFile, state);

    const accepted = await client.placeStockOrder({
      clientOrderId,
      symbol: intent.symbol,
      side: intent.side,
      notional: intent.notional,
      qty: intent.qty,
      positionEffect: intent.side === 'sell' ? 'close' : 'open',
    });
    const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
    const status = accepted?.order?.status ?? 'accepted';
    logger.log(
      `[${isoNow}] ORDER ${intent.side.toUpperCase()} ${intent.symbol} ` +
        `cid=${clientOrderId} id=${orderId} status=${status} est=$${intent.estNotional.toFixed(2)} reason=${intent.reason}`,
    );
  }

  saveState(config.stateFile, state);
  return { traded: actions.length > 0, sessionInfo, actions, diagnostics };
}

export async function main() {
  const config = loadBotConfig(process.env);
  const client = new PredictedClient({ apiBase: config.apiBase, apiKey: config.apiKey });
  const marketData = new MarketDataProvider({
    priceFeedUrl: config.priceFeedUrl,
    referencePrices: config.referencePrices,
    referencePrice: config.referencePrice,
  });

  const state = loadState(config.stateFile, config.commit8);

  // Recover monotonic order tag counter from predicted.gg history on startup.
  try {
    const existingOrders = await client.getOrders(100);
    syncSeqFromOrders(state, existingOrders?.items ?? [], config.commit8);
    saveState(config.stateFile, state);
  } catch (err) {
    console.warn(`[${new Date().toISOString()}] order seq sync warning: ${err.message}`);
  }

  console.log(
    `Starting SteadyPulse Equities bot (handle=${config.handle || 'unknown'}, asset_class=${ASSET_CLASS}, ` +
      `tif=${TIME_IN_FORCE}, commit8=${config.commit8}, seq=${state.seq}, symbols=${config.symbols.join(',')}, ` +
      `maxPos=${config.risk.maxPosFrac}, maxGross=${config.risk.maxGrossFrac}, dryRun=${config.dryRun}, credSource=${config.credentialSource})`,
  );

  let stopping = false;
  const handleSignal = (sig) => {
    console.log(`[${new Date().toISOString()}] Received ${sig}; saving state and shutting down cleanly.`);
    stopping = true;
    saveState(config.stateFile, state);
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  while (!stopping) {
    let sleepSec = config.pollIntervalSec;
    try {
      const result = await runTick({ config, client, marketData, state });
      if (!result.sessionInfo.isRegularOpen) {
        if (result.sessionInfo.nextOpenMs) {
          const secUntilOpen = Math.max(15, Math.floor((result.sessionInfo.nextOpenMs - Date.now()) / 1000) - 90);
          sleepSec = Math.min(config.closedPollSec, secUntilOpen);
        } else {
          sleepSec = config.closedPollSec;
        }
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
      sleepSec = Math.min(config.pollIntervalSec, 30);
    }

    if (config.runOnce || stopping) break;
    await sleep(sleepSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`Fatal bot error: ${err.message}`);
    process.exit(1);
  });
}
