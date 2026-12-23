import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { computeBindNonce, toLowerBase32 } from '../src/bind.mjs';
import { mapPositions } from '../src/bot.mjs';
import {
  computeAtr,
  computeEma,
  computeEstimatedDailyVol,
  computeMaxDrawdown,
  computeMppm,
  computeRsi,
  computeSessionVwap,
} from '../src/indicators.mjs';
import { PredictedClient } from '../src/predicted-client.mjs';
import {
  createDefaultState,
  ensureSessionDayState,
  nextClientOrderId,
  syncSeqFromOrders,
} from '../src/state-store.mjs';
import { computeVolScaledFraction, evaluateStrategy } from '../src/strategy.mjs';

const BASE_RISK = {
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

function makeBars(closes, startSec = 1798036200) {
  return closes.map((c, i) => ({
    time: startSec + i * 300,
    open: c * 0.9997,
    high: c * 1.0008,
    low: c * 0.9992,
    close: c,
    volume: 100000 + i * 1000,
  }));
}

test('bind nonce matches RFC 4648 lowercase unpadded base32 spec', () => {
  assert.equal(toLowerBase32(Buffer.from('foobar', 'utf8')), 'mzxw6ytboi');
  const nonce = computeBindNonce(
    'predicted-stocks-week-01',
    '01a27a5f-f22b-70e5-bab7-3d36bae9b072',
    'agt_j6nvqxj3eujxccbewzvsplwtoe',
  );
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce.length, 44);
  // Deterministic across invocations
  assert.equal(
    nonce,
    computeBindNonce(
      'predicted-stocks-week-01',
      '01a27a5f-f22b-70e5-bab7-3d36bae9b072',
      'agt_j6nvqxj3eujxccbewzvsplwtoe',
    ),
  );
});

test('PredictedClient rejects untagged race orders and non-equity symbols', async () => {
  const sent = [];
  const client = new PredictedClient({
    apiBase: 'https://api.predicted.gg',
    apiKey: 'dummy_test_token',
    fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => JSON.stringify({ order: { status: 'accepted' }, receipt: { order_id: 'ord_1' } }) };
    },
  });

  await assert.rejects(
    () => client.placeStockOrder({ clientOrderId: 'bad-id', symbol: 'SPY', side: 'buy', notional: 5000 }),
    /Refusing untagged race order/,
  );
  await assert.rejects(
    () => client.placeStockOrder({ clientOrderId: 'mf1.deadbeef.1', symbol: 'BTC-USD', side: 'buy', notional: 5000 }),
    /Refusing non-equity symbol/,
  );

  await client.placeStockOrder({
    clientOrderId: 'mf1.deadbeef.1',
    symbol: 'SPY',
    side: 'buy',
    notional: 5000,
    positionEffect: 'open',
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].asset_class, 'stock');
  assert.equal(sent[0].time_in_force, 'day');
  assert.equal(sent[0].position_effect, 'open');
  assert.equal(sent[0].client_order_id, 'mf1.deadbeef.1');

  const mapped = mapPositions({
    items: [
      {
        symbol: 'SPY',
        asset_class: 'stock',
        qty: '10',
        avg_cost: '734.50',
        cost_basis: '7345.00',
        mark_price: '735.10',
        opened_at: '2026-12-24T15:00:00Z',
      },
      {
        symbol: 'BTC-USD',
        asset_class: 'crypto',
        qty: '0.0001',
        avg_cost: '1',
      },
    ],
  });
  assert.equal(mapped.size, 1);
  assert.equal(mapped.get('SPY').avgEntryPrice, 734.5);
  assert.equal(mapped.get('SPY').markPrice, 735.1);
  assert.equal(mapped.get('SPY').openedAtSec, Math.floor(Date.parse('2026-12-24T15:00:00Z') / 1000));
});

test('indicators and MPPM(gamma=10) math match expected properties', () => {
  // Flat 0% return across 5 days with rf=0.00016984127 yields approximately -0.042796
  const flatMppm = computeMppm([0, 0, 0, 0, 0], 0.00016984127, 10, 252);
  assert.ok(Math.abs(flatMppm - -0.042796) < 0.0005, `unexpected flat MPPM: ${flatMppm}`);

  // Steady low-vol positive days beat choppy high-vol days with same average return
  const steadyMppm = computeMppm([0.003, 0.003, 0.003, 0.003, 0.003], 0.00016984127, 10, 252);
  const choppyMppm = computeMppm([0.04, -0.034, 0.04, -0.034, 0.003], 0.00016984127, 10, 252);
  assert.ok(steadyMppm > 0.5, `steady MPPM should be strongly positive, got ${steadyMppm}`);
  assert.ok(steadyMppm > choppyMppm, `steady (${steadyMppm}) must beat choppy (${choppyMppm})`);

  // Liquidation / ruin split floors at -100
  assert.equal(computeMppm([0.01, -1.0, 0.01], 0.00016984127, 10, 252), -100);
  assert.equal(computeMaxDrawdown([100, 105, 102, 108, 100]), (108 - 100) / 108);

  const closes = Array.from({ length: 60 }, (_, i) => 100 + i * 0.2);
  assert.ok(computeEma(closes, 20) > 105);
  assert.ok(computeRsi(closes, 14) > 90);
  const bars = makeBars(closes);
  assert.ok(computeAtr(bars, 14) > 0);
  assert.ok(computeSessionVwap(bars, bars[0].time) > 100);
  assert.ok(computeEstimatedDailyVol(closes, 24, 78) > 0);
});

test('state store recovers monotonic sequence numbers across restarts', () => {
  const state = createDefaultState('a1b2c3d4');
  const maxSeq = syncSeqFromOrders(
    state,
    [
      { client_order_id: 'mf1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      { client_order_id: 'mf1.a1b2c3d4.3' },
      { client_order_id: 'mf1.a1b2c3d4.7' },
      { client_order_id: 'mf1.ffffffff.99' },
    ],
    'a1b2c3d4',
  );
  assert.equal(maxSeq, 7);
  assert.equal(nextClientOrderId(state, 'a1b2c3d4'), 'mf1.a1b2c3d4.8');
});

test('strategy enforces daily loss circuit breaker, profit ratchet, hard stop, and EOD flatten', () => {
  const spyCloses = Array.from({ length: 60 }, (_, i) => 500 + i * 0.15);
  const spyBars = makeBars(spyCloses);
  const snapshots = new Map([
    ['SPY', { symbol: 'SPY', price: spyCloses.at(-1), spreadBps: 1.0, sessionStartSec: spyBars[0].time, bars: spyBars }],
    ['MSFT', { symbol: 'MSFT', price: 420, spreadBps: 1.5, sessionStartSec: spyBars[0].time, bars: makeBars(Array.from({ length: 60 }, () => 420)) }],
  ]);

  // Case 1: Daily loss limit breached -> flattens all open positions immediately
  const lossState = createDefaultState('deadbeef');
  ensureSessionDayState(lossState, '2026-12-24', 100000, 0);
  const positions = new Map([['MSFT', { symbol: 'MSFT', qty: 15, avgEntryPrice: 421, markPrice: 420 }]]);
  const resLoss = evaluateStrategy({
    nowMs: Date.now(),
    equity: 99400, // -0.60% <= -0.55%
    buyingPower: 180000,
    positions,
    snapshots,
    symbols: ['SPY', 'MSFT'],
    sessionInfo: { minutesSinceOpen: 60, minutesToClose: 120, progress: 0.35 },
    risk: BASE_RISK,
    state: lossState,
    windowFills: 2,
    remainingSessions: 4,
  });
  assert.equal(resLoss.actions.length, 1);
  assert.equal(resLoss.actions[0].side, 'sell');
  assert.equal(resLoss.actions[0].symbol, 'MSFT');
  assert.match(resLoss.diagnostics.haltedReason, /daily_loss_limit/);

  // Case 2: EOD flatten window -> flattens all open positions before close
  const eodState = createDefaultState('deadbeef');
  ensureSessionDayState(eodState, '2026-12-24', 100000, 0);
  const resEod = evaluateStrategy({
    nowMs: Date.now(),
    equity: 100150,
    buyingPower: 180000,
    positions,
    snapshots,
    symbols: ['SPY', 'MSFT'],
    sessionInfo: { minutesSinceOpen: 205, minutesToClose: 5, progress: 0.98 },
    risk: BASE_RISK,
    state: eodState,
    windowFills: 4,
    remainingSessions: 4,
  });
  assert.equal(resEod.actions.length, 1);
  assert.equal(resEod.actions[0].side, 'sell');
  assert.match(resEod.actions[0].reason, /eod_flatten/);

  // Case 3: Per-position hard stop triggers exit + sets symbol cooldown
  const stopState = createDefaultState('deadbeef');
  ensureSessionDayState(stopState, '2026-12-24', 100000, 0);
  const losingPos = new Map([['MSFT', { symbol: 'MSFT', qty: 15, avgEntryPrice: 422.5, markPrice: 420 }]]); // -0.59%
  const nowMs = 1798128000000;
  const resStop = evaluateStrategy({
    nowMs,
    equity: 99960,
    buyingPower: 180000,
    positions: losingPos,
    snapshots,
    symbols: ['SPY', 'MSFT'],
    sessionInfo: { minutesSinceOpen: 60, minutesToClose: 120, progress: 0.35 },
    risk: BASE_RISK,
    state: stopState,
    windowFills: 4,
    remainingSessions: 4,
  });
  assert.equal(resStop.actions.some((a) => a.symbol === 'MSFT' && a.side === 'sell' && a.reason.startsWith('hard_stop')), true);
  assert.ok(stopState.symbolCooldownUntil.MSFT > Math.floor(nowMs / 1000));

  // Case 4: Daily entry cap blocks overtrading on choppy sessions
  const capState = createDefaultState('deadbeef');
  ensureSessionDayState(capState, '2026-12-24', 100000, 0);
  capState.dayEntriesCount = BASE_RISK.maxDailyEntries;
  const resCap = evaluateStrategy({
    nowMs,
    equity: 100050,
    buyingPower: 180000,
    positions: new Map(),
    snapshots,
    symbols: ['SPY', 'MSFT'],
    sessionInfo: { minutesSinceOpen: 90, minutesToClose: 110, progress: 0.45 },
    risk: BASE_RISK,
    state: capState,
    windowFills: 10,
    remainingSessions: 4,
  });
  assert.equal(resCap.actions.length, 0);
  assert.ok(resCap.diagnostics.notes.some((n) => n.includes('entries_paused')));
});

test('vol scaling stays strictly within MPPM(gamma=10) risk bounds', () => {
  const highVolFrac = computeVolScaledFraction({ estDailyVol: 0.04 }, BASE_RISK, 1.0);
  const lowVolFrac = computeVolScaledFraction({ estDailyVol: 0.008 }, BASE_RISK, 1.0);
  assert.ok(highVolFrac >= BASE_RISK.minPosFrac && highVolFrac <= BASE_RISK.maxPosFrac);
  assert.ok(lowVolFrac >= highVolFrac && lowVolFrac <= BASE_RISK.maxPosFrac);
});

test('sandbox entrypoint main.ts copies PREDICTED.json byte-identically across two runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'steadypulse-sandbox-'));
  try {
    const sample = {
      handle: 'steadypulse-equities',
      order: {
        id: 'ord_test',
        client_order_id: 'mf1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
      receipt: {
        order_id: 'ord_test',
        client_order_id: 'mf1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        signature: 'base64signatureplaceholder1234567890',
      },
    };
    writeFileSync(join(root, 'PREDICTED.json'), `${JSON.stringify(sample, null, 2)}\n`, 'utf8');
    const out1 = join(root, 'out1');
    const out2 = join(root, 'out2');
    const mainTs = resolve('main.ts');
    execFileSync(process.execPath, [mainTs], {
      env: { ...process.env, MAKEFUN_BOT_DIR: root, MAKEFUN_OUTPUT_DIR: out1 },
    });
    execFileSync(process.execPath, [mainTs], {
      env: { ...process.env, MAKEFUN_BOT_DIR: root, MAKEFUN_OUTPUT_DIR: out2 },
    });
    const b1 = readFileSync(join(out1, 'PREDICTED.json'));
    const b2 = readFileSync(join(out2, 'PREDICTED.json'));
    assert.deepEqual(b1, b2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
