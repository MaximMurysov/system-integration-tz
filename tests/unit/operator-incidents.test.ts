import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  closeIncidentSchema,
  incidentListQuerySchema,
  manualRetrySchema,
  taskSchema,
} from '../../packages/contracts/dist';
import { OperatorIncidentsService } from '../../apps/api/dist/operator/operator-incidents-service';

describe('F06 incident contracts', () => {
  it('normalizes and validates closeIncidentSchema reason', () => {
    const parsed = closeIncidentSchema.parse({
      reason: '  External\r\nsystem down  ',
    });
    expect(parsed.reason).toBe('External\nsystem down');
    expect(closeIncidentSchema.safeParse({ reason: '   ' }).success).toBe(
      false,
    );
    expect(
      closeIncidentSchema.safeParse({ reason: 'a'.repeat(501) }).success,
    ).toBe(false);
    expect(
      closeIncidentSchema.safeParse({ reason: 'ok', extra: 1 }).success,
    ).toBe(false);
  });

  it('validates optional manualRetrySchema reason', () => {
    expect(manualRetrySchema.parse({})).toEqual({});
    expect(manualRetrySchema.parse({ reason: '  retry now ' })).toEqual({
      reason: 'retry now',
    });
    expect(manualRetrySchema.safeParse({ reason: '   ' }).success).toBe(false);
    expect(manualRetrySchema.safeParse({ extra: true }).success).toBe(false);
  });

  it('defaults incidentListQuerySchema to page 1, pageSize 20, status OPEN', () => {
    expect(incidentListQuerySchema.parse({})).toEqual({
      page: 1,
      pageSize: 20,
      incidentStatus: 'OPEN',
    });
    expect(
      incidentListQuerySchema.safeParse({ incidentStatus: 'NONE' }).success,
    ).toBe(false);
  });

  it('requires incidentStatus on taskSchema', () => {
    const valid = taskSchema.safeParse({
      id: '11111111-1111-4111-8111-111111111111',
      operationId: '22222222-2222-4222-8222-222222222222',
      ownerId: '33333333-3333-4333-8333-333333333333',
      title: 'Test',
      description: 'Desc',
      executionStatus: 'NOT_CONFIRMED',
      deliveryStatus: 'FAILED',
      incidentStatus: 'OPEN',
      createdAt: '2026-12-02T12:00:00.000Z',
      updatedAt: '2026-12-02T12:00:00.000Z',
    });
    expect(valid.success).toBe(true);
  });
});

describe('OperatorIncidentsService', () => {
  const operator = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    login: 'operator',
    role: 'OPERATOR' as const,
  };
  const taskId = '11111111-1111-4111-8111-111111111111';

  function createService(
    overrides: Partial<{
      list: jest.Mock;
      detail: jest.Mock;
      manualRetry: jest.Mock;
      closeIncident: jest.Mock;
    }> = {},
  ) {
    const repo = {
      list: overrides.list ?? jest.fn(),
      detail: overrides.detail ?? jest.fn(),
      manualRetry: overrides.manualRetry ?? jest.fn(),
      closeIncident: overrides.closeIncident ?? jest.fn(),
    };
    return {
      repo,
      service: new OperatorIncidentsService(repo as never),
    };
  }

  it('throws NotFoundException when detail or mutation target is missing', async () => {
    const { service } = createService({
      detail: jest.fn().mockResolvedValue(null),
      manualRetry: jest.fn().mockResolvedValue({ kind: 'not_found' }),
      closeIncident: jest.fn().mockResolvedValue({ kind: 'not_found' }),
    });
    await expect(service.detail(taskId)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.retry(operator, taskId, {})).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      service.close(operator, taskId, { reason: 'Stopped' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps conflict codes to 409 ConflictException with machine code', async () => {
    const { service } = createService({
      manualRetry: jest.fn().mockResolvedValue({
        kind: 'conflict',
        code: 'DELIVERY_ALREADY_ACTIVE',
      }),
      closeIncident: jest.fn().mockResolvedValue({
        kind: 'conflict',
        code: 'INCIDENT_ALREADY_CLOSED',
      }),
    });

    await expect(service.retry(operator, taskId, {})).rejects.toMatchObject({
      status: 409,
      response: { code: 'DELIVERY_ALREADY_ACTIVE' },
    });
    await expect(
      service.close(operator, taskId, { reason: 'Done' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('maps temporary PostgreSQL errors to 503 ServiceUnavailableException', async () => {
    const dbError = new Error('Query read timeout');
    const { service } = createService({
      list: jest.fn().mockRejectedValue(dbError),
    });
    await expect(
      service.list({ page: 1, pageSize: 20, incidentStatus: 'OPEN' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
