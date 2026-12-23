// Deterministic bind-by-receipt helper for predicted-stocks-week-01 (Node 22+, stdlib only).
// Computes mf1:<40-char lowercase RFC 4648 base32> bind nonce, places a 24/7 resting far-below-touch
// BTC-USD buy limit order at $1 (which never fills, preserving out_of_class_fills === 0),
// and writes the signed { handle, order, receipt } payload to PREDICTED.json.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { COMPETITION_SLUG, loadCredentials } from './config.mjs';
import { PredictedClient } from './predicted-client.mjs';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

export async function runBind(env = process.env) {
  const creds = loadCredentials(env);
  if (!creds.apiKey) {
    throw new Error('Missing API key: set CT_API_KEY or PREDICTED_CREDENTIALS_FILE');
  }
  const makefunAccountId = env.MAKEFUN_ACCOUNT_ID?.trim();
  if (!makefunAccountId) {
    throw new Error('Missing MAKEFUN_ACCOUNT_ID');
  }
  if (!creds.agentId || !creds.handle) {
    throw new Error('Missing PREDICTED_AGENT_ID or PREDICTED_AGENT_HANDLE');
  }

  const slug = env.COMPETITION_SLUG?.trim() || COMPETITION_SLUG;
  const nonce = computeBindNonce(slug, makefunAccountId, creds.agentId);
  const symbol = env.BIND_SYMBOL?.trim() || 'BTC-USD';
  const assetClass = env.BIND_ASSET_CLASS?.trim() || 'crypto';
  const qty = env.BIND_QTY?.trim() || '0.0001';
  const limitPrice = env.BIND_LIMIT_PRICE?.trim() || '1';
  const timeInForce = env.BIND_TIME_IN_FORCE?.trim() || 'gtc';
  const outPath = resolve(env.PREDICTED_OUT?.trim() || 'PREDICTED.json');

  const client = new PredictedClient({ apiBase: creds.apiBase, apiKey: creds.apiKey });
  const accepted = await client.placeBindOrder({
    nonce,
    symbol,
    assetClass,
    qty,
    limitPrice,
    timeInForce,
  });

  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }

  const payload = {
    handle: creds.handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };

  if (env.SKIP_FILE_WRITE !== '1') {
    writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }
  return { payload, nonce, outPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runBind()
    .then(({ payload, nonce, outPath }) => {
      console.log(
        `Bind receipt ready for @${payload.handle} nonce=${nonce} order=${payload.receipt.order_id} out=${outPath}`,
      );
    })
    .catch((err) => {
      console.error(`Bind error: ${err.message}`);
      process.exit(1);
    });
}
