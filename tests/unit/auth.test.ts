import type { LookupAddress, LookupAllOptions } from 'node:dns';
import dns from 'node:dns/promises';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { readAuthConfig } from '../../apps/api/dist/auth/auth-config';
import { LoginSource } from '../../apps/api/dist/auth/login-source';
import { LoginThrottle } from '../../apps/api/dist/auth/login-throttle';
import { isTemporaryDatabaseError } from '../../packages/main-db/dist';
import { Prisma } from '../../packages/main-db/dist/generated/client';

it('disables authentication over local HTTP without an explicit opt-in', () => {
  expect(readAuthConfig({ WEB_PORT: '15173', AUTH_ORIGIN: '' })).toEqual({
    origin: undefined,
    secure: true,
  });
  expect(() =>
    readAuthConfig({ AUTH_ORIGIN: 'http://127.0.0.1:15173' }),
  ).toThrow('Loopback HTTP requires AUTH_ALLOW_INSECURE_LOCAL_HTTP=true.');
});

it('enables HTTP only on an exact loopback origin with opt-in', () => {
  const optIn = { AUTH_ALLOW_INSECURE_LOCAL_HTTP: 'true' };
  expect(readAuthConfig({ ...optIn, WEB_PORT: '15184' })).toEqual({
    origin: 'http://127.0.0.1:15184',
    secure: false,
  });
  expect(
    readAuthConfig({ ...optIn, AUTH_ORIGIN: 'http://[::1]:15184' }),
  ).toEqual({ origin: 'http://[::1]:15184', secure: false });
  expect(() =>
    readAuthConfig({ ...optIn, AUTH_ORIGIN: 'http://app.example' }),
  ).toThrow('AUTH_ORIGIN');
});

it('derives the canonical origin for WEB_PORT=80 and keeps explicit origins strict', () => {
  const env = { AUTH_ALLOW_INSECURE_LOCAL_HTTP: 'true', WEB_PORT: '80' };
  expect(readAuthConfig(env)).toEqual({
    origin: 'http://127.0.0.1',
    secure: false,
  });
  for (const AUTH_ORIGIN of ['http://127.0.0.1:80', 'http://127.0.0.1/']) {
    expect(() => readAuthConfig({ ...env, AUTH_ORIGIN })).toThrow(
      'AUTH_ORIGIN',
    );
  }
});

it.each([undefined, 'true'])(
  'requires a Secure cookie for HTTPS with local HTTP flag %s',
  (flag) => {
    const origin = 'https://app.example';
    expect(
      readAuthConfig({
        AUTH_ORIGIN: origin,
        AUTH_ALLOW_INSECURE_LOCAL_HTTP: flag,
      }),
    ).toEqual({ origin, secure: true });
  },
);

it('limits a rapid series per source and admits one after its retry interval', async () => {
  jest.useFakeTimers();
  try {
    const limiter = new LoginThrottle();
    const work = jest.fn().mockResolvedValue('verified');
    const run = (source = '192.0.2.1') => limiter.run(work, source);
    for (let attempt = 0; attempt < 20; attempt += 1) await run();
    await expect(run()).rejects.toMatchObject({
      status: 429,
      retryAfter: 3,
    });
    jest.advanceTimersByTime(2_999);
    await expect(run()).rejects.toMatchObject({
      status: 429,
      retryAfter: 1,
    });
    expect(work).toHaveBeenCalledTimes(20);
    await expect(run('192.0.2.2')).resolves.toBe('verified');
    jest.advanceTimersByTime(1);
    await expect(run()).resolves.toBe('verified');
    await expect(run()).rejects.toMatchObject({ status: 429 });
  } finally {
    jest.useRealTimers();
  }
});

it('bounds source storage and admits new addresses after the idle interval', async () => {
  jest.useFakeTimers();
  try {
    const limiter = new LoginThrottle();
    const work = jest.fn().mockResolvedValue('verified');
    for (let source = 1; source <= 4_096; source += 1) {
      await limiter.run(work, `2001:db8::${source.toString(16)}`);
    }
    await expect(limiter.run(work, '192.0.2.1')).rejects.toMatchObject({
      status: 429,
      retryAfter: 60,
    });
    jest.advanceTimersByTime(60_000);
    await expect(limiter.run(work, '192.0.2.1')).resolves.toBe('verified');
  } finally {
    jest.useRealTimers();
  }
});

function sourceRequest(peer: string, header: string) {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: peer });
  const request = new IncomingMessage(socket);
  request.headers['x-si-client-ip'] = header;
  return request;
}

it('accepts the proxy-supplied address only from the configured peer', async () => {
  const source = new LoginSource(
    readAuthConfig({ AUTH_TRUSTED_PROXY_HOST: '192.0.2.8' }),
  );
  await expect(
    source.read(sourceRequest('::ffff:192.0.2.8', '192.0.2.10')),
  ).resolves.toBe('192.0.2.10');
  await expect(
    source.read(sourceRequest('192.0.2.9', '192.0.2.10')),
  ).resolves.toBe('192.0.2.9');
  await expect(
    source.read(sourceRequest('192.0.2.8', '192.0.2.10, 192.0.2.11')),
  ).resolves.toBe('192.0.2.8');
});

it('uses the socket peer when DNS fails and caches the failed lookup briefly', async () => {
  const lookup = jest
    .spyOn(dns, 'lookup')
    .mockRejectedValue(new Error('DNS unavailable'));
  try {
    const source = new LoginSource(
      readAuthConfig({ AUTH_TRUSTED_PROXY_HOST: 'web.example' }),
    );
    const request = sourceRequest('192.0.2.8', '192.0.2.10');
    await expect(
      Promise.all([source.read(request), source.read(request)]),
    ).resolves.toEqual(['192.0.2.8', '192.0.2.8']);
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {
    lookup.mockRestore();
  }
});

it('replaces the trusted proxy address when its five-second DNS cache expires', async () => {
  const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
  const dnsLookupAll: {
    lookup: (
      hostname: string,
      options: LookupAllOptions,
    ) => Promise<LookupAddress[]>;
  } = dns;
  const lookup = jest
    .spyOn(dnsLookupAll, 'lookup')
    .mockResolvedValueOnce([{ address: '192.0.2.8', family: 4 }])
    .mockResolvedValueOnce([{ address: '192.0.2.9', family: 4 }]);
  try {
    const source = new LoginSource(
      readAuthConfig({ AUTH_TRUSTED_PROXY_HOST: 'web.example' }),
    );
    const client = '192.0.2.10';
    const oldPeer = '192.0.2.8';
    const newPeer = '192.0.2.9';
    const read = (peer: string) => source.read(sourceRequest(peer, client));
    await expect(read(oldPeer)).resolves.toBe(client);

    clock.mockReturnValue(4_999);
    await expect(read(oldPeer)).resolves.toBe(client);
    await expect(read(newPeer)).resolves.toBe(newPeer);
    expect(lookup).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(5_000);
    await expect(read(oldPeer)).resolves.toBe(oldPeer);
    await expect(read(newPeer)).resolves.toBe(client);
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally {
    lookup.mockRestore();
    clock.mockRestore();
  }
});

it.each([
  ['Unable to start a transaction in the given time.', true],
  [
    'Transaction already closed: A query cannot be executed on a committed transaction.',
    false,
  ],
])(
  'classifies only the confirmed P2028 start timeout (%s)',
  (detail, temporary) => {
    const error = new Prisma.PrismaClientKnownRequestError(
      `Transaction API error: ${detail}`,
      { code: 'P2028', clientVersion: '7.2.0' },
    );
    expect(isTemporaryDatabaseError(error)).toBe(temporary);
  },
);

it.each([
  ['canceling statement due to statement timeout', true],
  ['canceling statement due to user request', false],
])(
  'distinguishes a PostgreSQL statement timeout from cancellation (%s)',
  (message, temporary) => {
    const error = new Error('DriverAdapterError', {
      cause: {
        kind: 'postgres',
        code: '57014',
        message,
        originalMessage: message,
      },
    });
    error.name = 'DriverAdapterError';
    expect(isTemporaryDatabaseError(error)).toBe(temporary);
  },
);

it.each([
  ['57014', 'canceling statement due to statement timeout', true],
  ['57014', 'canceling statement due to user request', false],
  ['23503', 'foreign key violation', false],
  ['42601', 'syntax error', false],
])(
  'classifies only known transient causes in raw-query P2010 (%s: %s)',
  (code, message, temporary) => {
    const driverAdapterError = new Error('DriverAdapterError', {
      cause: { kind: 'postgres', code, message, originalMessage: message },
    });
    driverAdapterError.name = 'DriverAdapterError';
    const error = new Prisma.PrismaClientKnownRequestError('Raw query failed', {
      code: 'P2010',
      clientVersion: '7.2.0',
      meta: { driverAdapterError },
    });
    expect(isTemporaryDatabaseError(error)).toBe(temporary);
  },
);

it('keeps a raw-query error without a verified adapter cause classified as internal', () => {
  const error = new Prisma.PrismaClientKnownRequestError('Raw query failed', {
    code: 'P2010',
    clientVersion: '7.2.0',
    meta: {
      code: '57014',
      message: 'canceling statement due to statement timeout',
    },
  });
  expect(isTemporaryDatabaseError(error)).toBe(false);
});
