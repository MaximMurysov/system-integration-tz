import {
  BadGatewayException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  AuthUser,
  ExternalOperationState,
} from '../../packages/contracts/dist';
import { ReconciliationService } from '../../apps/api/dist/reconciliation/reconciliation-service';
import type { ReconciliationRepository } from '../../apps/api/dist/reconciliation/reconciliation-repository';
import {
  ReconciliationClientError,
  type ReconciliationClient,
} from '../../apps/api/dist/reconciliation/reconciliation-client';
import { EmulatorControlService } from '../../apps/api/dist/emulator-control/emulator-control-service';
import {
  EmulatorControlClientError,
  type EmulatorControlClient,
} from '../../apps/api/dist/emulator-control/emulator-control-client';

const operator: AuthUser = {
  id: '00000000-0000-4000-8000-000000000002',
  login: 'operator',
  role: 'OPERATOR',
};

describe('ReconciliationService & EmulatorControlService unit (dist)', () => {
  const opId = '00000000-0000-4000-8000-000000000099';
  const extState: ExternalOperationState = {
    operationId: opId,
    state: 'NOT_FOUND',
  };

  it('reconciles single task and batch across outcomes and errors', async () => {
    const repo = {
      listByTask: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce([]),
      findTaskRef: jest.fn().mockResolvedValue({ id: 't1', operationId: opId }),
      applyExternalState: jest
        .fn()
        .mockResolvedValueOnce({
          kind: 'applied',
          record: {
            taskId: 't1',
            operationId: opId,
            outcome: 'RESTORED_TERMINAL',
          },
          detail: {},
        })
        .mockResolvedValueOnce({
          kind: 'applied',
          record: {
            taskId: 't2',
            operationId: opId,
            outcome: 'SYNCED_ACCEPTED',
          },
          detail: {},
        })
        .mockResolvedValueOnce({
          kind: 'applied',
          record: { taskId: 't3', operationId: opId, outcome: 'NO_CHANGE' },
          detail: {},
        })
        .mockResolvedValueOnce({
          kind: 'applied',
          record: { taskId: 't4', operationId: opId, outcome: 'CONFLICT' },
          detail: {},
        }),
      listUnconfirmedCandidates: jest.fn().mockResolvedValue([
        { id: 't1', operationId: opId },
        { id: 't2', operationId: opId },
        { id: 't3', operationId: opId },
        { id: 't4', operationId: opId },
        { id: 't5', operationId: opId },
      ]),
    } as unknown as ReconciliationRepository;
    const client = {
      fetchOperationState: jest
        .fn()
        .mockResolvedValueOnce(extState)
        .mockResolvedValueOnce(extState)
        .mockResolvedValueOnce(extState)
        .mockResolvedValueOnce(extState)
        .mockRejectedValueOnce(
          new ReconciliationClientError('EXTERNAL_UNAVAILABLE'),
        ),
    } as unknown as ReconciliationClient;

    const svc = new ReconciliationService(
      {
        enabled: true,
        url: 'http://127.0.0.1:4000/api/operations',
        secret: 's'.repeat(32),
      },
      repo,
      client,
    );
    await expect(svc.listTaskReconciliations('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(svc.listTaskReconciliations('t1')).resolves.toEqual([]);
    const batch = await svc.runBatch(operator, { limit: 10 });
    expect(batch).toMatchObject({
      checkedCount: 5,
      restoredCount: 1,
      syncedCount: 1,
      unchangedCount: 1,
      conflictCount: 1,
      failedCount: 1,
    });
  });

  it('bounds both external reads within one budget and does not apply an expired snapshot', async () => {
    jest.useFakeTimers();
    const task = { id: 't1', operationId: opId };
    const apply = jest
      .fn()
      .mockResolvedValueOnce({
        kind: 'refresh_snapshot',
        task,
      })
      .mockResolvedValue({ kind: 'ok', record: {}, detail: {} });
    const repo = {
      findTaskRef: jest.fn().mockResolvedValue(task),
      applyExternalState: apply,
    } as unknown as ReconciliationRepository;
    const fetchState = jest.fn(
      (_id: string, signal?: AbortSignal) =>
        new Promise<ExternalOperationState>((resolve, reject) => {
          const timer = setTimeout(() => resolve(extState), 2500);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new ReconciliationClientError('EXTERNAL_UNAVAILABLE'));
            },
            { once: true },
          );
        }),
    );
    const svc = new ReconciliationService(
      {
        enabled: true,
        url: 'http://127.0.0.1:4000/api/operations',
        secret: 's'.repeat(32),
      },
      repo,
      { fetchOperationState: fetchState } as unknown as ReconciliationClient,
    );
    try {
      const request = svc.reconcileTask(operator, 't1', {});
      const assertion = expect(request).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await jest.advanceTimersByTimeAsync(5000);
      await assertion;
      expect(fetchState).toHaveBeenCalledTimes(2);
      expect(apply).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds the whole batch and reports candidates not processed before the deadline', async () => {
    jest.useFakeTimers();
    const tasks = ['t1', 't2', 't3'].map((id) => ({ id, operationId: opId }));
    const apply = jest.fn().mockResolvedValue({
      kind: 'ok',
      record: { taskId: 't1', operationId: opId, outcome: 'NO_CHANGE' },
      detail: {},
    });
    const repo = {
      listUnconfirmedCandidates: jest.fn().mockResolvedValue(tasks),
      applyExternalState: apply,
    } as unknown as ReconciliationRepository;
    const fetchState = jest.fn(
      (_id: string, signal?: AbortSignal) =>
        new Promise<ExternalOperationState>((resolve, reject) => {
          const timer = setTimeout(() => resolve(extState), 2500);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new ReconciliationClientError('EXTERNAL_UNAVAILABLE'));
            },
            { once: true },
          );
        }),
    );
    const svc = new ReconciliationService(
      {
        enabled: true,
        url: 'http://127.0.0.1:4000/api/operations',
        secret: 's'.repeat(32),
      },
      repo,
      { fetchOperationState: fetchState } as unknown as ReconciliationClient,
    );
    try {
      const request = svc.runBatch(operator, { limit: 3 });
      await jest.advanceTimersByTimeAsync(3500);
      const result = await request;
      expect(result).toMatchObject({
        checkedCount: 2,
        skippedCount: 1,
        failedCount: 1,
      });
      expect(result.items.map((item) => item.status)).toEqual([
        'ok',
        'error',
        'skipped',
      ]);
      expect(fetchState).toHaveBeenCalledTimes(2);
      expect(apply).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('maps EmulatorControlService disabled, success, and client errors', async () => {
    const client = {
      fetchState: jest
        .fn()
        .mockRejectedValueOnce(
          new EmulatorControlClientError('EXTERNAL_BAD_RESPONSE'),
        )
        .mockRejectedValueOnce(new Error('network')),
      setScenario: jest
        .fn()
        .mockRejectedValueOnce(
          new EmulatorControlClientError('EXTERNAL_UNAVAILABLE'),
        ),
    } as unknown as EmulatorControlClient;

    const disabled = new EmulatorControlService({ enabled: false }, client);
    await expect(disabled.getState()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    const enabled = new EmulatorControlService(
      {
        enabled: true,
        url: 'http://127.0.0.1:4000/api/control',
        secret: 's'.repeat(32),
      },
      client,
    );
    await expect(enabled.getState()).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    await expect(enabled.getState()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(
      enabled.setScenario({ mode: 'NORMAL', count: 1, delayMs: 0 }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
