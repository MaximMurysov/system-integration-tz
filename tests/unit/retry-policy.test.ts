import {
  classifyTransportError,
  retryDelay,
} from '../../apps/worker/dist/retry-policy';

it('applies capped exponential backoff with deterministic jitter', () => {
  expect(retryDelay(1, () => 0)).toBe(1600);
  expect(retryDelay(2, () => 0.5)).toBe(4000);
  expect(retryDelay(4, () => 1)).toBe(19200);
  expect(retryDelay(10, () => 1)).toBe(72000);
});

it.each(['HPE_INVALID_VERSION', 'HPE_CR_EXPECTED', 'HPE_STRICT'])(
  'classifies %s as a permanent HTTP parser error',
  (code) => {
    expect(classifyTransportError(code)).toEqual({
      kind: 'permanent',
      errorCode: 'INVALID_HTTP_RESPONSE',
    });
  },
);

it('keeps incomplete response and network errors retryable', () => {
  expect(classifyTransportError('HPE_INVALID_EOF_STATE')).toEqual({
    kind: 'retryable',
    errorCode: 'NETWORK_ERROR',
  });
  expect(classifyTransportError('ECONNRESET')).toEqual({
    kind: 'retryable',
    errorCode: 'NETWORK_ERROR',
  });
});
