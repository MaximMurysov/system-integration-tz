import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ExternalEvent, InboxAck } from '@system-integration/contracts';
import { isTemporaryDatabaseError } from '@system-integration/main-db';
import { InboxRepository } from './inbox-repository';

@Injectable()
export class InboxService {
  constructor(private readonly repository: InboxRepository) {}

  private async storage<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (isTemporaryDatabaseError(error)) {
        throw new ServiceUnavailableException();
      }
      throw error;
    }
  }

  async ingest(event: ExternalEvent): Promise<InboxAck> {
    const result = await this.storage(() => this.repository.ingest(event));

    if (result.kind === 'conflict') {
      await this.storage(() =>
        this.repository.recordProtocolError({
          taskId: result.taskId,
          eventId: event.eventId,
          operationId: event.operationId,
          version: event.version,
          reasonCode: result.reason,
          payloadHash: result.payloadHash,
        }),
      );
      console.warn(
        JSON.stringify({
          event: 'inbox_protocol_conflict',
          reason: result.reason,
          eventId: event.eventId.toLowerCase(),
          operationId: event.operationId.toLowerCase(),
          version: event.version,
        }),
      );
      throw new ConflictException();
    }

    if (result.kind === 'unknown_operation') {
      await this.storage(() =>
        this.repository.recordProtocolError({
          taskId: null,
          eventId: event.eventId,
          operationId: event.operationId,
          version: event.version,
          reasonCode: 'UNKNOWN_OPERATION',
          payloadHash: result.payloadHash,
        }),
      );
      console.warn(
        JSON.stringify({
          event: 'inbox_unknown_operation',
          eventId: event.eventId.toLowerCase(),
          operationId: event.operationId.toLowerCase(),
          version: event.version,
        }),
      );
      throw new NotFoundException();
    }

    return { status: result.kind };
  }
}
