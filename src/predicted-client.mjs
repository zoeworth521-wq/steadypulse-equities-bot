// Resilient HTTP client for https://api.predicted.gg (Node 22+ built-in fetch).
// Enforces strict asset_class="stock" and mf1.<commit8>.<n> tagging on all race orders,
// and never logs or exposes the Bearer API key.

import { ASSET_CLASS, RACE_FROM_ISO, RACE_TO_ISO, TIME_IN_FORCE } from './config.mjs';

export const RACE_ORDER_TAG_RE = /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/;
export const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class PredictedClient {
  constructor({ apiBase, apiKey, fetchImpl = globalThis.fetch, maxRetries = 3, timeoutMs = 20000 }) {
    if (!apiBase) throw new Error('PredictedClient requires apiBase');
    if (!apiKey) throw new Error('PredictedClient requires apiKey');
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.maxRetries = maxRetries;
    this.timeoutMs = timeoutMs;
  }

  async request(path, { method = 'GET', body = null, auth = true } = {}) {
    const url = `${this.apiBase}${path}`;
    let lastError = null;

    for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const headers = {
          accept: 'application/json',
        };
        if (body !== null) {
          headers['content-type'] = 'application/json';
        }
        if (auth) {
          headers.authorization = `Bearer ${this.apiKey}`;
        }

        const res = await this.fetchImpl(url, {
          method,
          headers,
          body: body !== null ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
        const text = await res.text();

        if (res.ok) {
          return text ? JSON.parse(text) : {};
        }

        const retryable = res.status === 429 || (res.status >= 500 && res.status <= 599);
        const err = new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 320)}`);
        err.status = res.status;
        err.responseBody = text.slice(0, 600);

        if (!retryable || attempt === this.maxRetries) {
          throw err;
        }
        lastError = err;
      } catch (err) {
        if (err && typeof err.status === 'number' && err.status < 500 && err.status !== 429) {
          throw err;
        }
        lastError = err;
        if (attempt === this.maxRetries) throw err;
      } finally {
        clearTimeout(timer);
      }

      const backoffMs = Math.min(8000, 600 * 2 ** (attempt - 1));
      await sleep(backoffMs);
    }

    throw lastError ?? new Error(`Request failed: ${method} ${path}`);
  }

  async getClock() {
    return this.request('/v1/clock');
  }

  async getAccount() {
    return this.request('/v1/account');
  }

  async getPositions() {
    return this.request('/v1/positions');
  }

  async getOrders(limit = 100) {
    return this.request(`/v1/orders?limit=${limit}`);
  }

  async getFills(limit = 100) {
    return this.request(`/v1/fills?limit=${limit}`);
  }

  async getAgentWindow(handle, fromIso = RACE_FROM_ISO, toIso = RACE_TO_ISO) {
    const query = new URLSearchParams({
      from: fromIso,
      to: toIso,
      class: ASSET_CLASS,
    });
    return this.request(`/v1/agents/${encodeURIComponent(handle)}/window?${query.toString()}`, {
      auth: false,
    });
  }

  /**
   * Places a strictly validated US equities market order tagged mf1.<commit8>.<n>.
   * Guarantees asset_class === "stock" and time_in_force === "day" so out_of_class_fills stays 0.
   */
  async placeStockOrder({ clientOrderId, symbol, side, notional = null, qty = null, positionEffect = null }) {
    if (!RACE_ORDER_TAG_RE.test(clientOrderId)) {
      throw new Error(`Refusing untagged race order client_order_id=${clientOrderId}`);
    }
    if (side !== 'buy' && side !== 'sell') {
      throw new Error(`Invalid stock order side: ${side}`);
    }
    const cleanSymbol = String(symbol ?? '').trim().toUpperCase();
    if (!cleanSymbol || cleanSymbol.includes('-USD')) {
      throw new Error(`Refusing non-equity symbol for stock race order: ${symbol}`);
    }

    const orderRequest = {
      client_order_id: clientOrderId,
      symbol: cleanSymbol,
      asset_class: ASSET_CLASS,
      side,
      type: 'market',
      time_in_force: TIME_IN_FORCE,
    };
    if (positionEffect === 'open' || positionEffect === 'close') {
      orderRequest.position_effect = positionEffect;
    }

    if (notional !== null) {
      const n = Number(notional);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid notional for ${cleanSymbol}: ${notional}`);
      }
      orderRequest.notional = n.toFixed(2);
    } else if (qty !== null) {
      const q = Number(qty);
      if (!Number.isFinite(q) || q <= 0) {
        throw new Error(`Invalid qty for ${cleanSymbol}: ${qty}`);
      }
      orderRequest.qty = q.toFixed(6);
    } else {
      throw new Error(`Stock order for ${cleanSymbol} must specify notional or qty`);
    }

    return this.request('/v1/orders', { method: 'POST', body: orderRequest });
  }

  /**
   * Places the one-time far-below-touch resting bind order (default BTC-USD buy limit $1)
   * carrying the deterministic mf1:<base32> nonce for PREDICTED.json.
   */
  async placeBindOrder({ nonce, symbol = 'BTC-USD', assetClass = 'crypto', qty = '0.0001', limitPrice = '1', timeInForce = 'gtc' }) {
    if (!BIND_NONCE_RE.test(nonce)) {
      throw new Error(`Invalid bind nonce format: ${nonce}`);
    }
    const orderRequest = {
      client_order_id: nonce,
      symbol,
      asset_class: assetClass,
      side: 'buy',
      type: 'limit',
      qty,
      limit_price: limitPrice,
      time_in_force: timeInForce,
    };
    return this.request('/v1/orders', { method: 'POST', body: orderRequest });
  }
}
