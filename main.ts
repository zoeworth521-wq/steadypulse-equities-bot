// Sandbox entrypoint for predicted-stocks-week-01 (program/v1, Node 22, stdlib only).
// Runs offline with env_secrets: false and copies PREDICTED.json to /output/PREDICTED.json
// after validating that the bind receipt JSON structure is intact and deterministic.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const BIND_FILE = 'PREDICTED.json';

function validateBindPayload(rawText: string): void {
  const parsed = JSON.parse(rawText) as {
    handle?: unknown;
    order?: { client_order_id?: unknown };
    receipt?: { signature?: unknown; client_order_id?: unknown };
  };
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('PREDICTED.json must be a JSON object');
  }
  if (typeof parsed.handle !== 'string' || parsed.handle.trim().length === 0) {
    throw new Error('PREDICTED.json is missing a valid agent handle');
  }
  const orderCid = parsed.order?.client_order_id;
  const receiptCid = parsed.receipt?.client_order_id;
  if (typeof orderCid !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(orderCid)) {
    throw new Error('PREDICTED.json order.client_order_id is not a valid mf1 bind nonce');
  }
  if (receiptCid !== orderCid) {
    throw new Error('PREDICTED.json receipt.client_order_id does not match order.client_order_id');
  }
  if (typeof parsed.receipt?.signature !== 'string' || parsed.receipt.signature.length < 16) {
    throw new Error('PREDICTED.json is missing a signed predicted.gg receipt');
  }
}

const sourcePath = join(BOT_DIR, BIND_FILE);
const targetPath = join(OUTPUT_DIR, BIND_FILE);

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  const content = readFileSync(sourcePath, 'utf8');
  validateBindPayload(content);
  copyFileSync(sourcePath, targetPath);
} catch (err) {
  console.error(`Failed to copy validated ${BIND_FILE} from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
