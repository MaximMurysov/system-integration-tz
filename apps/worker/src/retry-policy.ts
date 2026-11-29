const retryableHttpParserErrors = new Set([
  'HPE_INVALID_EOF_STATE',
  'HPE_INTERNAL',
  'HPE_PAUSED',
  'HPE_PAUSED_UPGRADE',
  'HPE_PAUSED_H2_UPGRADE',
  'HPE_USER',
]);

function isPermanentHttpParserError(code: unknown): boolean {
  if (typeof code !== 'string' || !code.startsWith('HPE_')) return false;
  if (retryableHttpParserErrors.has(code) || code.startsWith('HPE_CB_'))
    return false;
  return true;
}

export function classifyTransportError(code: unknown): {
  kind: 'retryable' | 'permanent';
  errorCode: string;
} {
  if (isPermanentHttpParserError(code))
    return { kind: 'permanent', errorCode: 'INVALID_HTTP_RESPONSE' };
  return { kind: 'retryable', errorCode: 'NETWORK_ERROR' };
}

export function retryDelay(
  attemptNumber: number,
  random = Math.random,
): number {
  const base = Math.min(60_000, 2_000 * 2 ** (attemptNumber - 1));
  return Math.round(base * (0.8 + 0.4 * random()));
}
