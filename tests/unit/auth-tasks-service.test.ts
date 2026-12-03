import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthUser } from '../../packages/contracts/dist';
import { hashPassword } from '../../packages/main-db/dist/password';
import { AuthService } from '../../apps/api/dist/auth/auth-service';
import type { AuthRepository } from '../../apps/api/dist/auth/auth-repository';
import { LoginThrottle } from '../../apps/api/dist/auth/login-throttle';
import { OwnershipPolicy } from '../../apps/api/dist/auth/ownership-policy';
import { TasksService } from '../../apps/api/dist/tasks/tasks-service';
import type { TasksRepository } from '../../apps/api/dist/tasks/tasks-repository';

const initiator: AuthUser = {
  id: '00000000-0000-4000-8000-000000000001',
  login: 'initiator',
  role: 'INITIATOR',
};
const operator: AuthUser = {
  id: '00000000-0000-4000-8000-000000000002',
  login: 'operator',
  role: 'OPERATOR',
};
const tempDbError = () => new Error('Connection terminated unexpectedly');

describe('AuthService unit', () => {
  let validHash: string;
  beforeAll(async () => {
    validHash = await hashPassword('CorrectPass123!');
  });

  function createAuthService(repoOverrides: Partial<AuthRepository> = {}) {
    const repo = {
      findCredentials: jest.fn(),
      replaceSession: jest.fn(),
      findSession: jest.fn(),
      revokeSession: jest.fn(),
      ...repoOverrides,
    } as unknown as AuthRepository;
    return { service: new AuthService(repo, new LoginThrottle()), repo };
  }

  it('logs in with valid credentials and rotates session', async () => {
    const { service, repo } = createAuthService({
      findCredentials: jest
        .fn()
        .mockResolvedValue({ id: initiator.id, passwordHash: validHash }),
      replaceSession: jest.fn().mockResolvedValue({
        status: 'ok',
        session: { user: initiator, csrfToken: 'csrf-1' },
      }),
    });
    const res = await service.login(
      { login: 'initiator', password: 'CorrectPass123!' },
      { previousToken: 'old-tok', reentry: true, source: '127.0.0.1' },
    );
    expect(res.session.user).toEqual(initiator);
    expect(res.token.length).toBeGreaterThan(20);
    expect(repo.replaceSession).toHaveBeenCalledTimes(1);
  });

  it('rejects bad credentials with 401 and session conflict with 409', async () => {
    const { service } = createAuthService({
      findCredentials: jest.fn().mockResolvedValue(null),
    });
    await expect(
      service.login(
        { login: 'unknown', password: 'wrong' },
        { reentry: false, source: '127.0.0.1' },
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    const conflictSvc = createAuthService({
      findCredentials: jest
        .fn()
        .mockResolvedValue({ id: initiator.id, passwordHash: validHash }),
      replaceSession: jest.fn().mockResolvedValue({ status: 'conflict' }),
    }).service;
    await expect(
      conflictSvc.login(
        { login: 'initiator', password: 'CorrectPass123!' },
        { reentry: false, source: '127.0.0.1' },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('authenticates active sessions, rejects missing/expired, and logs out', async () => {
    const { service } = createAuthService({
      findSession: jest
        .fn()
        .mockResolvedValueOnce({
          user: initiator,
          csrfToken: 'csrf-2',
          expiresAt: new Date(Date.now() + 60_000),
        })
        .mockResolvedValueOnce({
          user: initiator,
          csrfToken: 'csrf-2',
          expiresAt: new Date(Date.now() - 1000),
        }),
      revokeSession: jest.fn().mockResolvedValue({ count: 1 }),
    });
    await expect(service.authenticate(undefined)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    const ctx = await service.authenticate('valid-token');
    expect(ctx.user).toEqual(initiator);
    await expect(service.authenticate('expired-token')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(service.logout(ctx)).resolves.toBe(true);
  });
});

describe('TasksService unit', () => {
  function createTasksService(repoOverrides: Partial<TasksRepository> = {}) {
    const repo = {
      create: jest.fn(),
      list: jest.fn(),
      detail: jest.fn(),
      history: jest.fn(),
      attempts: jest.fn(),
      ...repoOverrides,
    } as unknown as TasksRepository;
    return { service: new TasksService(repo, new OwnershipPolicy()), repo };
  }

  it('handles create conflict, temporary DB error, and initiator ownerId restriction', async () => {
    const { service } = createTasksService({
      create: jest
        .fn()
        .mockResolvedValueOnce({ conflict: true })
        .mockRejectedValueOnce(tempDbError()),
    });
    const input = { title: 't', description: 'desc' };
    await expect(service.create(initiator, 'k1', input)).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(service.create(initiator, 'k2', input)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(() =>
      service.list(initiator, { ownerId: operator.id, page: 1, pageSize: 20 }),
    ).toThrow(ForbiddenException);
  });

  it('maps all history event types, returns attempts, and throws 404 when missing', async () => {
    const now = new Date();
    const { service } = createTasksService({
      detail: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 't1' }),
      history: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          history: [
            {
              id: '1',
              taskId: 't1',
              eventType: 'TASK_CREATED',
              authorId: initiator.id,
              createdAt: now,
            },
            {
              id: '2',
              taskId: 't1',
              eventType: 'EXTERNAL_ACCEPTED',
              externalEventId: 'e1',
              occurredAt: now,
              createdAt: now,
            },
            {
              id: '3',
              taskId: 't1',
              eventType: 'EXECUTION_SUCCEEDED',
              externalEventId: 'e2',
              executionId: 'x1',
              occurredAt: now,
              createdAt: now,
            },
            {
              id: '4',
              taskId: 't1',
              eventType: 'EXECUTION_REJECTED',
              externalEventId: 'e3',
              errorCode: 'REJECTED',
              occurredAt: now,
              createdAt: now,
            },
          ],
        }),
      attempts: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ outbox: null }),
    });
    await expect(service.detail(operator, 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.detail(operator, 't1')).resolves.toEqual({ id: 't1' });
    await expect(service.history(operator, 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const events = await service.history(operator, 't1');
    expect(events.map((e) => e.eventType)).toEqual([
      'TASK_CREATED',
      'EXTERNAL_ACCEPTED',
      'EXECUTION_SUCCEEDED',
      'EXECUTION_REJECTED',
    ]);
    await expect(service.attempts(operator, 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.attempts(operator, 't1')).resolves.toEqual([]);
  });
});
