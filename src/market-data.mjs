// Dual-source external US equities market data fetcher (Node 22+ stdlib only).
// predicted.gg intentionally omits venue quotes; this module fetches 5-minute OHLCV bars
// from Yahoo Finance (query1 with query2 failover) and cross-checks or falls back to
// Nasdaq real-time quote info, plus optional PRICE_FEED_URL / REFERENCE_PRICES overrides.

import { ETF_SYMBOLS } from './config.mjs';

const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

function parseDollarNumber(raw) {
  if (raw == null) return null;
  const cleaned = String(raw).replace(/[$,%\s,]/g, '');
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? num : null;
}

async function fetchJsonWithTimeout(url, fetchImpl = globalThis.fetch, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: {
        accept: 'application/json,text/plain,*/*',
        'user-agent': USER_AGENT,
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchYahooBars(symbol, { interval = '5m', range = '5d', fetchImpl = globalThis.fetch } = {}) {
  let lastErr = null;
  for (const host of YAHOO_HOSTS) {
    const url = `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}&includePrePost=false`;
    try {
      const doc = await fetchJsonWithTimeout(url, fetchImpl);
      const result = doc?.chart?.result?.[0];
      if (!result) throw new Error(`Empty Yahoo chart response for ${symbol}`);

      const meta = result.meta ?? {};
      const timestamps = result.timestamp ?? [];
      const quote = result.indicators?.quote?.[0] ?? {};
      const opens = quote.open ?? [];
      const highs = quote.high ?? [];
      const lows = quote.low ?? [];
      const closes = quote.close ?? [];
      const volumes = quote.volume ?? [];

      const bars = [];
      for (let i = 0; i < timestamps.length; i += 1) {
        const c = Number(closes[i]);
        const o = Number(opens[i] ?? c);
        const h = Number(highs[i] ?? c);
        const l = Number(lows[i] ?? c);
        const v = Number(volumes[i] ?? 0);
        const t = Number(timestamps[i]);
        if (!Number.isFinite(t) || !Number.isFinite(c) || c <= 0) continue;
        bars.push({
          time: t,
          open: Number.isFinite(o) && o > 0 ? o : c,
          high: Number.isFinite(h) && h > 0 ? Math.max(h, c) : c,
          low: Number.isFinite(l) && l > 0 ? Math.min(l, c) : c,
          close: c,
          volume: Number.isFinite(v) && v >= 0 ? v : 0,
        });
      }

      const regularPrice = Number(meta.regularMarketPrice);
      const lastBarClose = bars.length > 0 ? bars[bars.length - 1].close : null;
      const price = Number.isFinite(regularPrice) && regularPrice > 0 ? regularPrice : lastBarClose;
      if (!(price > 0)) {
        throw new Error(`No positive price in Yahoo chart for ${symbol}`);
      }

      const prevClose = Number(meta.chartPreviousClose ?? meta.previousClose);
      const regularPeriod = meta.currentTradingPeriod?.regular;
      const sessionStartSec = Number(regularPeriod?.start ?? 0);
      const sessionEndSec = Number(regularPeriod?.end ?? 0);

      return {
        symbol,
        source: 'yahoo',
        price,
        bid: null,
        ask: null,
        spreadBps: null,
        prevClose: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null,
        marketTimeSec: Number(meta.regularMarketTime ?? (bars[bars.length - 1]?.time ?? 0)),
        sessionStartSec: Number.isFinite(sessionStartSec) ? sessionStartSec : 0,
        sessionEndSec: Number.isFinite(sessionEndSec) ? sessionEndSec : 0,
        bars,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`Yahoo chart fetch failed for ${symbol}`);
}

export async function fetchNasdaqQuote(symbol, { fetchImpl = globalThis.fetch } = {}) {
  const assetClass = ETF_SYMBOLS.has(symbol.toUpperCase()) ? 'etf' : 'stocks';
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/info?assetclass=${assetClass}`;
  const doc = await fetchJsonWithTimeout(url, fetchImpl);
  const primary = doc?.data?.primaryData;
  if (!primary) {
    throw new Error(`Empty Nasdaq quote for ${symbol}`);
  }
  const last = parseDollarNumber(primary.lastSalePrice);
  const bid = parseDollarNumber(primary.bidPrice);
  const ask = parseDollarNumber(primary.askPrice);
  const price = last ?? (bid && ask ? (bid + ask) / 2 : bid ?? ask);
  if (!(price > 0)) {
    throw new Error(`No valid price from Nasdaq for ${symbol}`);
  }
  const spreadBps = bid && ask && ask >= bid ? ((ask - bid) / ((ask + bid) / 2)) * 10000 : null;
  return {
    symbol,
    source: 'nasdaq',
    price,
    bid,
    ask,
    spreadBps,
  };
}

export class MarketDataProvider {
  constructor({ priceFeedUrl = '', referencePrices = new Map(), referencePrice = null, fetchImpl = globalThis.fetch } = {}) {
    this.priceFeedUrl = priceFeedUrl;
    this.referencePrices = referencePrices;
    this.referencePrice = referencePrice;
    this.fetchImpl = fetchImpl;
    this.barCache = new Map();
  }

  async fetchSnapshot(symbol, positionMarkPrice = null) {
    const sym = symbol.toUpperCase();

    if (this.priceFeedUrl) {
      const url = this.priceFeedUrl.includes('{symbol}')
        ? this.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(sym))
        : this.priceFeedUrl;
      const doc = await fetchJsonWithTimeout(url, this.fetchImpl);
      const price = Number(doc?.[sym] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
      if (Number.isFinite(price) && price > 0) {
        const cached = this.barCache.get(sym) ?? [];
        const nowSec = Math.floor(Date.now() / 1000);
        const bars = [...cached, { time: nowSec, open: price, high: price, low: price, close: price, volume: 1 }].slice(-200);
        this.barCache.set(sym, bars);
        return {
          symbol: sym,
          source: 'custom_feed',
          price,
          bid: null,
          ask: null,
          spreadBps: null,
          prevClose: null,
          marketTimeSec: nowSec,
          sessionStartSec: 0,
          sessionEndSec: 0,
          bars,
        };
      }
    }

    const refPrice = this.referencePrices.get(sym) ?? this.referencePrice;
    if (Number.isFinite(refPrice) && refPrice > 0) {
      const cached = this.barCache.get(sym) ?? [];
      const nowSec = Math.floor(Date.now() / 1000);
      const bars = [...cached, { time: nowSec, open: refPrice, high: refPrice, low: refPrice, close: refPrice, volume: 1 }].slice(-200);
      this.barCache.set(sym, bars);
      return {
        symbol: sym,
        source: 'reference',
        price: refPrice,
        bid: null,
        ask: null,
        spreadBps: null,
        prevClose: null,
        marketTimeSec: nowSec,
        sessionStartSec: 0,
        sessionEndSec: 0,
        bars,
      };
    }

    let snapshot = null;
    try {
      snapshot = await fetchYahooBars(sym, { fetchImpl: this.fetchImpl });
      this.barCache.set(sym, snapshot.bars);
    } catch {
      snapshot = null;
    }

    // Secondary Nasdaq quote enriches bid/ask spread or rescues Yahoo transient failures.
    try {
      const nq = await fetchNasdaqQuote(sym, { fetchImpl: this.fetchImpl });
      if (snapshot) {
        snapshot.bid = nq.bid;
        snapshot.ask = nq.ask;
        snapshot.spreadBps = nq.spreadBps;
        // If Yahoo regularMarketPrice lags materially behind live quote, blend with live price.
        if (Math.abs(nq.price - snapshot.price) / snapshot.price < 0.03) {
          snapshot.price = nq.price;
        }
      } else {
        const cached = this.barCache.get(sym) ?? [];
        const nowSec = Math.floor(Date.now() / 1000);
        const bars = [...cached, { time: nowSec, open: nq.price, high: nq.price, low: nq.price, close: nq.price, volume: 1 }].slice(-200);
        this.barCache.set(sym, bars);
        snapshot = {
          symbol: sym,
          source: 'nasdaq_fallback',
          price: nq.price,
          bid: nq.bid,
          ask: nq.ask,
          spreadBps: nq.spreadBps,
          prevClose: null,
          marketTimeSec: nowSec,
          sessionStartSec: 0,
          sessionEndSec: 0,
          bars,
        };
      }
    } catch {
      // Yahoo alone is sufficient when Nasdaq is unavailable or rate-limited.
    }

    if (snapshot) return snapshot;

    if (Number.isFinite(positionMarkPrice) && positionMarkPrice > 0) {
      const cached = this.barCache.get(sym) ?? [];
      return {
        symbol: sym,
        source: 'position_mark',
        price: positionMarkPrice,
        bid: null,
        ask: null,
        spreadBps: null,
        prevClose: null,
        marketTimeSec: Math.floor(Date.now() / 1000),
        sessionStartSec: 0,
        sessionEndSec: 0,
        bars: cached,
      };
    }

    return null;
  }

  async fetchUniverse(symbols, positionsMap = new Map()) {
    const unique = [...new Set(symbols.map((s) => s.toUpperCase()))];
    const results = await Promise.all(
      unique.map(async (sym) => {
        const pos = positionsMap.get(sym);
        const snap = await this.fetchSnapshot(sym, pos?.markPrice ?? null);
        return [sym, snap];
      }),
    );
    const out = new Map();
    for (const [sym, snap] of results) {
      if (snap) out.set(sym, snap);
    }
    return out;
  }
}
