import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

const secretPattern = /^[\x21-\x7e]{32,}$/;
const timestampPattern = /^(?:0|[1-9]\d{0,11})$/;
const signaturePattern = /^sha256=([0-9a-f]{64})$/;
const maxSkewSeconds = 300;

export const controlSecretKey = Symbol('controlSecret');

export function readEmulatorControlSecret(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const secret = env.EMULATOR_CONTROL_SECRET;
  if (!secret) return undefined;
  if (!secretPattern.test(secret)) {
    throw new Error(
      'EMULATOR_CONTROL_SECRET must be at least 32 printable ASCII characters',
    );
  }
  return secret;
}

function canonicalPayload(
  timestamp: string,
  method: 'GET' | 'POST',
  path: string,
  rawBody: string,
): string {
  return method === 'GET'
    ? `${timestamp}.GET.${path}`
    : `${timestamp}.${method}.${path}.${rawBody}`;
}

export function signControlRequest(
  secret: string,
  timestamp: string,
  method: 'GET' | 'POST',
  path: string,
  rawBody = '',
): string {
  const digest = createHmac('sha256', secret)
    .update(canonicalPayload(timestamp, method, path, rawBody), 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

export function verifyControlHeaders(
  secret: string,
  headers: IncomingHttpHeaders,
  method: 'GET' | 'POST',
  path: string,
  rawBody = '',
  nowMs = Date.now(),
): boolean {
  const tsHeader = headers['x-control-timestamp'];
  const sigHeader = headers['x-control-signature'];
  if (typeof tsHeader !== 'string' || typeof sigHeader !== 'string') {
    return false;
  }
  if (!timestampPattern.test(tsHeader)) return false;
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - Number(tsHeader)) > maxSkewSeconds) return false;
  const match = signaturePattern.exec(sigHeader);
  if (!match) return false;
  const supplied = Buffer.from(match[1]!, 'hex');
  const expected = createHmac('sha256', secret)
    .update(canonicalPayload(tsHeader, method, path, rawBody), 'utf8')
    .digest();
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}
