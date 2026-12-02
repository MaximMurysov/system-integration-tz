import * as z from 'zod/mini';
import { uuidSchema } from './primitives';

export const externalAcceptedEventSchema = z.strictObject({
  eventId: uuidSchema,
  operationId: uuidSchema,
  version: z.literal(1),
  status: z.literal('ACCEPTED'),
  occurredAt: z.iso.datetime(),
});

export const externalSucceededEventSchema = z.strictObject({
  eventId: uuidSchema,
  operationId: uuidSchema,
  version: z.literal(2),
  status: z.literal('SUCCEEDED'),
  occurredAt: z.iso.datetime(),
  result: z.strictObject({ executionId: uuidSchema }),
});

export const externalRejectedEventSchema = z.strictObject({
  eventId: uuidSchema,
  operationId: uuidSchema,
  version: z.literal(2),
  status: z.literal('REJECTED'),
  occurredAt: z.iso.datetime(),
  result: z.strictObject({ code: z.literal('REJECTED_BY_SCENARIO') }),
});

export const externalEventSchema = z.discriminatedUnion('status', [
  externalAcceptedEventSchema,
  externalSucceededEventSchema,
  externalRejectedEventSchema,
]);

export type ExternalAcceptedEvent = z.infer<typeof externalAcceptedEventSchema>;
export type ExternalSucceededEvent = z.infer<
  typeof externalSucceededEventSchema
>;
export type ExternalRejectedEvent = z.infer<typeof externalRejectedEventSchema>;
export type ExternalEvent = z.infer<typeof externalEventSchema>;
