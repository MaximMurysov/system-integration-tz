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
