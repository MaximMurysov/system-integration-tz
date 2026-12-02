import { createHash } from 'node:crypto';
import { InternalServerErrorException } from '@nestjs/common';
import {
  externalAcceptedEventSchema,
  externalRejectedEventSchema,
  externalSucceededEventSchema,
} from '@system-integration/contracts';
import type { ExternalOperationState } from '@system-integration/contracts';
import type { EmulatorDatabase } from '@system-integration/emulator-db';

export function readOperationState(
  db: EmulatorDatabase,
  operationId: string,
): Promise<ExternalOperationState> {
  const normalizedId = operationId.toLowerCase();
  return db.$transaction(
    async (tx) => {
      const operation = await tx.externalOperation.findUnique({
        where: { operationId: normalizedId },
        include: {
          execution: true,
          events: { orderBy: { version: 'asc' } },
        },
      });
      if (!operation) {
        return { operationId: normalizedId, state: 'NOT_FOUND' as const };
      }
      const payloadHash = createHash('sha256')
        .update(
          JSON.stringify({
            title: operation.title,
            description: operation.description,
          }),
        )
        .digest('hex');
      const v1Raw = operation.events.find((event) => event.version === 1);
      const v1 = externalAcceptedEventSchema.safeParse(v1Raw?.content);
      if (!v1.success) {
        throw new InternalServerErrorException('Corrupted v1 external event');
      }
      if (
        operation.status === 'ACCEPTED' ||
        operation.status === 'PROCESSING'
      ) {
        return {
          operationId: normalizedId,
          state: 'ACCEPTED' as const,
          payloadHash,
          acceptedEvent: v1.data,
        };
      }
      const v2Raw = operation.events.find((event) => event.version === 2);
      if (operation.status === 'SUCCEEDED') {
        const v2 = externalSucceededEventSchema.safeParse(v2Raw?.content);
        if (
          !v2.success ||
          !operation.execution ||
          v2.data.result.executionId.toLowerCase() !==
            operation.execution.executionId.toLowerCase()
        ) {
          throw new InternalServerErrorException(
            'Corrupted succeeded operation state',
          );
        }
        return {
          operationId: normalizedId,
          state: 'SUCCEEDED' as const,
          payloadHash,
          acceptedEvent: v1.data,
          terminalEvent: v2.data,
        };
      }
      const v2 = externalRejectedEventSchema.safeParse(v2Raw?.content);
      if (!v2.success || operation.execution) {
        throw new InternalServerErrorException(
          'Corrupted rejected operation state',
        );
      }
      return {
        operationId: normalizedId,
        state: 'REJECTED' as const,
        payloadHash,
        acceptedEvent: v1.data,
        terminalEvent: v2.data,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
