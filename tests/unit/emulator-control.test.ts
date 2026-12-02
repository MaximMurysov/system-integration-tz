import {
  BadGatewayException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  emulatorControlStateSchema,
  setEmulatorScenarioInputSchema,
  type EmulatorControlState,
} from '../../packages/contracts/dist';
import {
  readEmulatorControlSecret,
  signControlRequest,
  verifyControlHeaders,
} from '../../apps/emulator/src/control-auth';
import { readEmulatorControlConfig } from '../../apps/api/src/emulator-control/emulator-control-config';
import {
  EmulatorControlClient,
  EmulatorControlClientError,
} from '../../apps/api/src/emulator-control/emulator-control-client';
import { EmulatorControlService } from '../../apps/api/src/emulator-control/emulator-control-service';

const validSecret = 'emulator-control-secret-32-chars-minimum!';
const sampleState: EmulatorControlState = {
  totals: { operations: 2, executions: 1, events: 3 },
  activeScenario: {
    id: '11111111-1111-4111-8111-111111111111',
    mode: 'DROP_RESPONSE',
    remaining: 1,
    delayMs: 0,
    createdAt: '2026-12-02T12:00:00.000Z',
  },
  recentScenarios: [],
  recentOperations: [],
  recentExecutions: [],
  recentEvents: [],
};

describe('Emulator control HMAC auth', () => {
  it('verifies GET and POST signatures within 300s skew and rejects tampered or expired headers', () => {
    const nowMs = 1_700_000_000_000;
    const ts = String(Math.floor(nowMs / 1000));
    const getSig = signControlRequest(
      validSecret,
      ts,
      'GET',
      '/api/control/state',
    );
    const getHeaders = {
      'x-control-timestamp': ts,
      'x-control-signature': getSig,
    };

    expect(
      verifyControlHeaders(
        validSecret,
        getHeaders,
        'GET',
        '/api/control/state',
        '',
        nowMs + 299_000,
      ),
    ).toBe(true);
    expect(
      verifyControlHeaders(
        validSecret,
        getHeaders,
        'GET',
        '/api/control/state',
        '',
        nowMs + 301_000,
      ),
    ).toBe(false);

    const body = JSON.stringify({
      mode: 'DROP_RESPONSE',
      count: 1,
      delayMs: 0,
    });
    const postSig = signControlRequest(
      validSecret,
      ts,
      'POST',
      '/api/control/scenarios',
      body,
    );
    const postHeaders = {
      'x-control-timestamp': ts,
      'x-control-signature': postSig,
    };

    expect(
      verifyControlHeaders(
        validSecret,
        postHeaders,
        'POST',
        '/api/control/scenarios',
        body,
        nowMs,
      ),
    ).toBe(true);
    expect(
      verifyControlHeaders(
        validSecret,
        postHeaders,
        'POST',
        '/api/control/scenarios',
        '{"mode":"NORMAL","count":1,"delayMs":0}',
        nowMs,
      ),
    ).toBe(false);
    expect(
      verifyControlHeaders(
        validSecret,
        getHeaders,
        'POST',
        '/api/control/scenarios',
        body,
        nowMs,
      ),
    ).toBe(false);
  });

  it('validates EMULATOR_CONTROL_SECRET format', () => {
    expect(readEmulatorControlSecret({})).toBeUndefined();
    expect(
      readEmulatorControlSecret({ EMULATOR_CONTROL_SECRET: validSecret }),
    ).toBe(validSecret);
    expect(() =>
      readEmulatorControlSecret({ EMULATOR_CONTROL_SECRET: 'too-short' }),
    ).toThrow(/EMULATOR_CONTROL_SECRET/);
    expect(() =>
      readEmulatorControlSecret({
        EMULATOR_CONTROL_SECRET: `${validSecret} space`,
      }),
    ).toThrow(/EMULATOR_CONTROL_SECRET/);
  });
});

describe('readEmulatorControlConfig & contracts', () => {
  it('defaults to disabled and validates enabled URL and secret strictly', () => {
    expect(readEmulatorControlConfig({})).toEqual({ enabled: false });
    expect(
      readEmulatorControlConfig({ EMULATOR_CONTROL_ENABLED: 'false' }),
    ).toEqual({ enabled: false });
    expect(() =>
      readEmulatorControlConfig({ EMULATOR_CONTROL_ENABLED: 'yes' }),
    ).toThrow(/EMULATOR_CONTROL_ENABLED/);
    expect(() =>
      readEmulatorControlConfig({
        EMULATOR_CONTROL_ENABLED: 'true',
        EMULATOR_CONTROL_URL: 'http://emulator:3001/wrong',
        EMULATOR_CONTROL_SECRET: validSecret,
      }),
    ).toThrow(/EMULATOR_CONTROL_URL/);
    expect(() =>
      readEmulatorControlConfig({
        EMULATOR_CONTROL_ENABLED: 'true',
        EMULATOR_CONTROL_URL: 'http://user:pass@emulator:3001/api/control',
        EMULATOR_CONTROL_SECRET: validSecret,
      }),
    ).toThrow(/EMULATOR_CONTROL_URL/);
    expect(() =>
      readEmulatorControlConfig({
        EMULATOR_CONTROL_ENABLED: 'true',
        EMULATOR_CONTROL_URL: 'http://emulator:3001/api/control',
        EMULATOR_CONTROL_SECRET: 'short',
      }),
    ).toThrow(/EMULATOR_CONTROL_SECRET/);

    expect(
      readEmulatorControlConfig({
        EMULATOR_CONTROL_ENABLED: 'true',
        EMULATOR_CONTROL_URL: 'http://emulator:3001/api/control',
        EMULATOR_CONTROL_SECRET: validSecret,
      }),
    ).toEqual({
      enabled: true,
      url: 'http://emulator:3001/api/control',
      secret: validSecret,
    });
  });

  it('enforces strict scenario input schema', () => {
    expect(
      setEmulatorScenarioInputSchema.safeParse({
        mode: 'DROP_RESPONSE',
        count: 2,
        delayMs: 1000,
      }).success,
    ).toBe(true);
    expect(
      setEmulatorScenarioInputSchema.safeParse({
        mode: 'DROP_RESPONSE',
        count: 0,
        delayMs: 0,
      }).success,
    ).toBe(false);
    expect(
      setEmulatorScenarioInputSchema.safeParse({
        mode: 'NORMAL',
        count: 1,
        delayMs: 0,
        extra: true,
      }).success,
    ).toBe(false);
  });
});

describe('EmulatorControlClient & EmulatorControlService', () => {
  const enabledConfig = {
    enabled: true as const,
    url: 'http://emulator:3001/api/control',
    secret: validSecret,
  };

  it('signs GET /state and POST /scenarios, enforces redirect:manual, timeout, size cap, and schema', async () => {
    const calls: string[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(url);
      const headers = new Headers(init?.headers);
      const ts = headers.get('x-control-timestamp') ?? '';
      const sig = headers.get('x-control-signature') ?? '';
      expect(init?.redirect).toBe('manual');
      if (url.endsWith('/state')) {
        expect(init?.method).toBe('GET');
        expect(sig).toBe(
          signControlRequest(validSecret, ts, 'GET', '/api/control/state'),
        );
        return new Response(JSON.stringify(sampleState), { status: 200 });
      }
      expect(init?.method).toBe('POST');
      const rawBody = String(init?.body ?? '');
      expect(sig).toBe(
        signControlRequest(
          validSecret,
          ts,
          'POST',
          '/api/control/scenarios',
          rawBody,
        ),
      );
      return new Response(JSON.stringify({ configured: true }), {
        status: 200,
      });
    };

    const client = new EmulatorControlClient(enabledConfig, fetchMock);
    expect(emulatorControlStateSchema.parse(await client.fetchState())).toEqual(
      sampleState,
    );
    expect(
      await client.setScenario({ mode: 'NORMAL', count: 1, delayMs: 0 }),
    ).toEqual({ configured: true });
    expect(calls).toHaveLength(2);
  });

  it('maps network errors and 5xx to EXTERNAL_UNAVAILABLE, and bad JSON / 4xx / >128KiB to EXTERNAL_BAD_RESPONSE', async () => {
    const clientWith = (impl: typeof fetch) =>
      new EmulatorControlClient(enabledConfig, impl);

    await expect(
      clientWith(async () => {
        throw new Error('timeout');
      }).fetchState(),
    ).rejects.toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
    await expect(
      clientWith(
        async () => new Response('fail', { status: 503 }),
      ).fetchState(),
    ).rejects.toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
    await expect(
      clientWith(async () => new Response('', { status: 302 })).fetchState(),
    ).rejects.toMatchObject({ code: 'EXTERNAL_BAD_RESPONSE' });

    const oversized = 'x'.repeat(128 * 1024 + 16);
    await expect(
      clientWith(
        async () =>
          new Response(oversized, {
            status: 200,
            headers: { 'Content-Length': String(oversized.length) },
          }),
      ).fetchState(),
    ).rejects.toMatchObject({ code: 'EXTERNAL_BAD_RESPONSE' });
    await expect(
      clientWith(
        async () => new Response('{"bad":true}', { status: 200 }),
      ).fetchState(),
    ).rejects.toBeInstanceOf(EmulatorControlClientError);
  });

  it('maps disabled config to 503 EMULATOR_CONTROL_DISABLED and client errors to 503/502', async () => {
    const disabledService = new EmulatorControlService(
      { enabled: false },
      new EmulatorControlClient({ enabled: false }),
    );
    await expect(disabledService.getState()).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(
      disabledService.setScenario({ mode: 'NORMAL', count: 1, delayMs: 0 }),
    ).rejects.toMatchObject({
      response: { code: 'EMULATOR_CONTROL_DISABLED' },
    });

    const badRespService = new EmulatorControlService(
      enabledConfig,
      new EmulatorControlClient(
        enabledConfig,
        async () => new Response('bad', { status: 400 }),
      ),
    );
    await expect(badRespService.getState()).rejects.toThrow(
      BadGatewayException,
    );
  });
});
