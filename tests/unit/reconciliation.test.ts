import { ReconciliationScanService } from '../../apps/api/src/reconciliation/reconciliation-scan-service';
import {
  BadGatewayException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  batchReconciliationInputSchema,
  externalOperationStateSchema,
  reconcileTaskInputSchema,
} from '../../packages/contracts/dist';
import {
  readEmulatorReconciliationSecret,
  signReconciliationPath,
  verifyReconciliationHeaders,
} from '../../apps/emulator/src/reconciliation-auth';
import { readReconciliationConfig } from '../../apps/api/src/reconciliation/reconciliation-config';
import {
  ReconciliationClient,
  ReconciliationClientError,
} from '../../apps/api/src/reconciliation/reconciliation-client';
import { ReconciliationService } from '../../apps/api/src/reconciliation/reconciliation-service';

const validSecret = 'reconciliation-secret-32-chars-minimum-ok';
const opId = '11111111-1111-4111-8111-111111111111';
const eventId1 = '22222222-2222-4222-8222-222222222222';
const eventId2 = '33333333-3333-4333-8333-333333333333';
const execId = '44444444-4444-4444-8444-444444444444';
const hash64 = 'a'.repeat(64);
const actor = {
  id: '55555555-5555-4555-8555-555555555555',
  login: 'operator',
  role: 'OPERATOR' as const,
};

describe('Reconciliation HMAC auth', () => {
  it('verifies valid signature within 300s skew and rejects expired or tampered headers', () => {
    const nowMs = 1_700_000_000_000;
    const ts = String(Math.floor(nowMs / 1000));
    const sig = signReconciliationPath(validSecret, ts, opId.toUpperCase());

    expect(
      verifyReconciliationHeaders(
        validSecret,
        { 'x-reconciliation-timestamp': ts, 'x-reconciliation-signature': sig },
        opId,
        nowMs + 299_000,
      ),
    ).toBe(true);

    expect(
      verifyReconciliationHeaders(
        validSecret,
        { 'x-reconciliation-timestamp': ts, 'x-reconciliation-signature': sig },
        opId,
        nowMs + 301_000,
      ),
    ).toBe(false);

    expect(
      verifyReconciliationHeaders(
        validSecret,
        { 'x-reconciliation-timestamp': ts, 'x-reconciliation-signature': sig },
        '99999999-9999-4999-8999-999999999999',
        nowMs,
      ),
    ).toBe(false);
  });

  it('validates EMULATOR_RECONCILIATION_SECRET format', () => {
    expect(readEmulatorReconciliationSecret({})).toBeUndefined();
    expect(
      readEmulatorReconciliationSecret({
        EMULATOR_RECONCILIATION_SECRET: validSecret,
      }),
    ).toBe(validSecret);
    expect(() =>
      readEmulatorReconciliationSecret({
        EMULATOR_RECONCILIATION_SECRET: 'too-short',
      }),
    ).toThrow(/EMULATOR_RECONCILIATION_SECRET/);
  });
});

describe('readReconciliationConfig & contracts', () => {
  it('defaults to disabled and validates enabled URL/secret strictly', () => {
    expect(readReconciliationConfig({})).toEqual({ enabled: false });
    expect(
      readReconciliationConfig({ RECONCILIATION_ENABLED: 'false' }),
    ).toEqual({ enabled: false });
    expect(() =>
      readReconciliationConfig({ RECONCILIATION_ENABLED: 'yes' }),
    ).toThrow(/RECONCILIATION_ENABLED/);

    expect(
      readReconciliationConfig({
        RECONCILIATION_ENABLED: 'true',
        RECONCILIATION_URL: 'http://emulator:3001/api/operations',
        RECONCILIATION_SECRET: validSecret,
      }),
    ).toEqual({
      enabled: true,
      url: 'http://emulator:3001/api/operations',
      secret: validSecret,
    });

    expect(() =>
      readReconciliationConfig({
        RECONCILIATION_ENABLED: 'true',
        RECONCILIATION_URL: 'http://emulator:3001/api/other',
        RECONCILIATION_SECRET: validSecret,
      }),
    ).toThrow(/RECONCILIATION_URL/);

    expect(() =>
      readReconciliationConfig({
        RECONCILIATION_ENABLED: 'true',
        RECONCILIATION_URL: 'http://emulator:3001/api/operations',
        RECONCILIATION_SECRET: 'short',
      }),
    ).toThrow(/RECONCILIATION_SECRET/);
  });

  it('validates reconciliation input and external state schemas', () => {
    expect(reconcileTaskInputSchema.parse({})).toEqual({});
    expect(reconcileTaskInputSchema.parse({ reason: '  check  ' })).toEqual({
      reason: 'check',
    });
    const scanId = '00000000-0000-4000-8000-000000000022';
    expect(batchReconciliationInputSchema.parse({ scanId })).toEqual({
      scanId,
    });
    expect(batchReconciliationInputSchema.safeParse({}).success).toBe(false);
    expect(
      batchReconciliationInputSchema.safeParse({ scanId, limit: 51 }).success,
    ).toBe(false);

    expect(
      externalOperationStateSchema.safeParse({
        operationId: opId,
        state: 'NOT_FOUND',
      }).success,
    ).toBe(true);

    expect(
      externalOperationStateSchema.safeParse({
        operationId: opId,
        state: 'SUCCEEDED',
        payloadHash: hash64,
        acceptedEvent: {
          eventId: eventId1,
          operationId: opId,
          version: 1,
          status: 'ACCEPTED',
          occurredAt: '2026-12-02T10:00:00.000Z',
        },
        terminalEvent: {
          eventId: eventId2,
          operationId: opId,
          version: 2,
          status: 'SUCCEEDED',
          occurredAt: '2026-12-02T10:00:01.000Z',
          result: { executionId: execId },
        },
      }).success,
    ).toBe(true);
  });
});

describe('ReconciliationClient', () => {
  it('signs request and validates matching operationId', async () => {
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(
        verifyReconciliationHeaders(
          validSecret,
          {
            'x-reconciliation-timestamp': headers['X-Reconciliation-Timestamp'],
            'x-reconciliation-signature': headers['X-Reconciliation-Signature'],
          },
          opId,
        ),
      ).toBe(true);
      return new Response(
        JSON.stringify({ operationId: opId, state: 'NOT_FOUND' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const client = new ReconciliationClient(
      {
        enabled: true,
        url: 'http://emulator:3001/api/operations',
        secret: validSecret,
      },
      fetchMock as unknown as typeof fetch,
    );

    const state = await client.fetchOperationState(opId);
    expect(state).toEqual({ operationId: opId, state: 'NOT_FOUND' });
  });

  it('maps 5xx and network failures to EXTERNAL_UNAVAILABLE, 4xx and mismatched operationId to EXTERNAL_BAD_RESPONSE', async () => {
    const serverErrorClient = new ReconciliationClient(
      {
        enabled: true,
        url: 'http://emulator:3001/api/operations',
        secret: validSecret,
      },
      (async () =>
        new Response('', { status: 503 })) as unknown as typeof fetch,
    );
    await expect(
      serverErrorClient.fetchOperationState(opId),
    ).rejects.toMatchObject({
      code: 'EXTERNAL_UNAVAILABLE',
    });

    const netErrorClient = new ReconciliationClient(
      {
        enabled: true,
        url: 'http://emulator:3001/api/operations',
        secret: validSecret,
      },
      (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    );
    await expect(
      netErrorClient.fetchOperationState(opId),
    ).rejects.toMatchObject({
      code: 'EXTERNAL_UNAVAILABLE',
    });

    const notFoundHttpClient = new ReconciliationClient(
      {
        enabled: true,
        url: 'http://emulator:3001/api/operations',
        secret: validSecret,
      },
      (async () =>
        new Response('', { status: 404 })) as unknown as typeof fetch,
    );
    await expect(
      notFoundHttpClient.fetchOperationState(opId),
    ).rejects.toMatchObject({
      code: 'EXTERNAL_BAD_RESPONSE',
    });

    const mismatchClient = new ReconciliationClient(
      {
        enabled: true,
        url: 'http://emulator:3001/api/operations',
        secret: validSecret,
      },
      (async () =>
        new Response(
          JSON.stringify({
            operationId: '99999999-9999-4999-8999-999999999999',
            state: 'NOT_FOUND',
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    );
    await expect(
      mismatchClient.fetchOperationState(opId),
    ).rejects.toMatchObject({
      code: 'EXTERNAL_BAD_RESPONSE',
    });

    const duplicateEventIdClient = new ReconciliationClient(
      {
        enabled: true,
        url: 'http://emulator:3001/api/operations',
        secret: validSecret,
      },
      (async () =>
        new Response(
          JSON.stringify({
            operationId: opId,
            state: 'SUCCEEDED',
            payloadHash: hash64,
            acceptedEvent: {
              eventId: eventId1,
              operationId: opId,
              version: 1,
              status: 'ACCEPTED',
              occurredAt: '2026-12-02T10:00:00.000Z',
            },
            terminalEvent: {
              eventId: eventId1,
              operationId: opId,
              version: 2,
              status: 'SUCCEEDED',
              occurredAt: '2026-12-02T10:00:01.000Z',
              result: { executionId: execId },
            },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    );
    await expect(
      duplicateEventIdClient.fetchOperationState(opId),
    ).rejects.toMatchObject({
      code: 'EXTERNAL_BAD_RESPONSE',
    });
  });
});

describe('ReconciliationService', () => {
  it('returns 503 RECONCILIATION_DISABLED when disabled', async () => {
    const repo = {
      findTaskRef: jest.fn(),
      listByTask: jest.fn(),
      applyExternalState: jest.fn(),
    };
    const client = { fetchOperationState: jest.fn() };
    const service = new ReconciliationService(
      { enabled: false },
      repo as never,
      client as never,
    );

    await expect(service.reconcileTask(actor, opId, {})).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    const scans = new ReconciliationScanService(
      { enabled: false },
      {} as never,
      service,
    );
    await expect(
      scans.start(actor.id, { scanId: opId }, Date.now() + 3500),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(repo.findTaskRef).not.toHaveBeenCalled();
  });

  it('maps missing task to 404 and client errors to 503/502', async () => {
    const repo = {
      findTaskRef: jest.fn().mockResolvedValueOnce(null).mockResolvedValue({
        id: opId,
        operationId: opId,
      }),
      listByTask: jest.fn(),
      applyExternalState: jest.fn(),
    };
    const client = {
      fetchOperationState: jest
        .fn()
        .mockRejectedValueOnce(
          new ReconciliationClientError('EXTERNAL_UNAVAILABLE'),
        )
        .mockRejectedValueOnce(
          new ReconciliationClientError('EXTERNAL_BAD_RESPONSE'),
        ),
    };
    const service = new ReconciliationService(
      {
        enabled: true,
        url: 'http://emulator:3001/api/operations',
        secret: validSecret,
      },
      repo as never,
      client as never,
    );

    await expect(service.reconcileTask(actor, opId, {})).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.reconcileTask(actor, opId, {})).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(service.reconcileTask(actor, opId, {})).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });
});
