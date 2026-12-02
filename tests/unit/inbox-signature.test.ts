import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { readInboxConfig } from '../../apps/api/dist/inbox/inbox-config';
import {
  canonicalEventHash,
  signInboxEvent,
  verifyInboxSignature,
  verifyTimestampHeader,
} from '../../apps/api/dist/inbox/inbox-signature';
import { InboxService } from '../../apps/api/dist/inbox/inbox-service';
import type { InboxRepository } from '../../apps/api/dist/inbox/inbox-repository';
import type { ExternalEvent } from '../../packages/contracts/dist';

const validSecret = 'a'.repeat(32);

describe('inbox config and signature verification', () => {
  it('stays disabled by default and fails fast when enabled with a weak secret', () => {
    expect(readInboxConfig({})).toEqual({ enabled: false, secret: '' });
    expect(readInboxConfig({ INBOX_ENABLED: 'false' })).toEqual({
      enabled: false,
      secret: '',
    });
    expect(() =>
      readInboxConfig({ INBOX_ENABLED: 'true', INBOX_WEBHOOK_SECRET: 'short' }),
    ).toThrow('Invalid inbox webhook secret');
    expect(() =>
      readInboxConfig({
        INBOX_ENABLED: 'true',
        INBOX_WEBHOOK_SECRET: ` ${'a'.repeat(32)} `,
      }),
    ).toThrow('Invalid inbox webhook secret');
    expect(
      readInboxConfig({
        INBOX_ENABLED: 'true',
        INBOX_WEBHOOK_SECRET: validSecret,
      }),
    ).toEqual({ enabled: true, secret: validSecret });
  });

  it('validates HMAC-SHA256 over timestamp and raw bytes within the 300s window', () => {
    const nowMs = 1_760_000_000_000;
    const timestamp = String(Math.floor(nowMs / 1000));
    const raw = Buffer.from('{"hello":"world"}', 'utf8');
    const signature = signInboxEvent(validSecret, timestamp, raw);

    expect(verifyTimestampHeader(timestamp, nowMs)).toBe(true);
    expect(
      verifyTimestampHeader(String(Math.floor(nowMs / 1000) - 301), nowMs),
    ).toBe(false);
    expect(
      verifyTimestampHeader(String(Math.floor(nowMs / 1000) + 301), nowMs),
    ).toBe(false);
    expect(verifyTimestampHeader('not-a-number', nowMs)).toBe(false);
    expect(verifyInboxSignature(validSecret, timestamp, raw, signature)).toBe(
      true,
    );
    expect(
      verifyInboxSignature(
        validSecret,
        timestamp,
        Buffer.from('{"hello":"World"}', 'utf8'),
        signature,
      ),
    ).toBe(false);
    expect(
      verifyInboxSignature('b'.repeat(32), timestamp, raw, signature),
    ).toBe(false);
    expect(
      verifyInboxSignature(validSecret, timestamp, raw, 'sha256=deadbeef'),
    ).toBe(false);
  });

  it('normalizes UUID case and ISO instants for canonical event hashes', () => {
    const eventId = randomUUID();
    const operationId = randomUUID();
    const executionId = randomUUID();
    const lower: ExternalEvent = {
      eventId: eventId.toLowerCase(),
      operationId: operationId.toLowerCase(),
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: '2026-12-02T12:00:00.000Z',
      result: { executionId: executionId.toLowerCase() },
    };
    const upper: ExternalEvent = {
      eventId: eventId.toUpperCase(),
      operationId: operationId.toUpperCase(),
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: '2026-12-02T12:00:00Z',
      result: { executionId: executionId.toUpperCase() },
    };
    const changed: ExternalEvent = {
      ...lower,
      result: { executionId: randomUUID() },
    };
    expect(canonicalEventHash(lower)).toBe(canonicalEventHash(upper));
    expect(canonicalEventHash(lower)).not.toBe(canonicalEventHash(changed));
  });
});

describe('InboxService outcome mapping', () => {
  const sampleEvent: ExternalEvent = {
    eventId: randomUUID(),
    operationId: randomUUID(),
    version: 2,
    status: 'SUCCEEDED',
    occurredAt: '2026-12-02T12:00:00.000Z',
    result: { executionId: randomUUID() },
  };

  it('maps conflicts, unknown operations, and temporary DB errors cleanly', async () => {
    const repo = {
      ingest: jest.fn(),
      recordProtocolError: jest.fn().mockResolvedValue(undefined),
    } as unknown as InboxRepository;
    const service = new InboxService(repo);

    (repo.ingest as jest.Mock).mockResolvedValueOnce({ kind: 'applied' });
    await expect(service.ingest(sampleEvent)).resolves.toEqual({
      status: 'applied',
    });

    (repo.ingest as jest.Mock).mockResolvedValueOnce({
      kind: 'conflict',
      reason: 'VERSION_CONFLICT',
      taskId: randomUUID(),
      payloadHash: '0'.repeat(64),
    });
    await expect(service.ingest(sampleEvent)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(repo.recordProtocolError).toHaveBeenCalledTimes(1);

    (repo.ingest as jest.Mock).mockResolvedValueOnce({
      kind: 'unknown_operation',
      payloadHash: '0'.repeat(64),
    });
    await expect(service.ingest(sampleEvent)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(repo.recordProtocolError).toHaveBeenCalledTimes(2);

    (repo.ingest as jest.Mock).mockRejectedValueOnce(
      new Error('Query read timeout'),
    );
    await expect(service.ingest(sampleEvent)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
