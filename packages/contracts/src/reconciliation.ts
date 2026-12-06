import * as z from 'zod/mini';
import {
  externalAcceptedEventSchema,
  externalRejectedEventSchema,
  externalSucceededEventSchema,
} from './events';
import {
  deliveryStatusSchema,
  executionStatusSchema,
  taskText,
  uuidSchema,
} from './primitives';

export const sha256HexSchema = z.string().check(z.regex(/^[0-9a-f]{64}$/));

export const externalOperationStateSchema = z.discriminatedUnion('state', [
  z.strictObject({
    operationId: uuidSchema,
    state: z.literal('NOT_FOUND'),
  }),
  z.strictObject({
    operationId: uuidSchema,
    state: z.literal('ACCEPTED'),
    payloadHash: sha256HexSchema,
    acceptedEvent: externalAcceptedEventSchema,
  }),
  z.strictObject({
    operationId: uuidSchema,
    state: z.literal('SUCCEEDED'),
    payloadHash: sha256HexSchema,
    acceptedEvent: externalAcceptedEventSchema,
    terminalEvent: externalSucceededEventSchema,
  }),
  z.strictObject({
    operationId: uuidSchema,
    state: z.literal('REJECTED'),
    payloadHash: sha256HexSchema,
    acceptedEvent: externalAcceptedEventSchema,
    terminalEvent: externalRejectedEventSchema,
  }),
]);

export const reconciliationExternalStateSchema = z.enum([
  'NOT_FOUND',
  'ACCEPTED',
  'SUCCEEDED',
  'REJECTED',
]);

export const reconciliationOutcomeSchema = z.enum([
  'RESTORED_TERMINAL',
  'SYNCED_ACCEPTED',
  'SYNCED_DELIVERY',
  'NO_CHANGE',
  'CONFLICT',
]);

export const reconciliationDiscrepancyCodeSchema = z.enum([
  'LOST_TERMINAL_RESULT',
  'LOST_ACCEPTANCE',
  'LOST_DELIVERY_ACK',
  'PAYLOAD_MISMATCH',
  'EXTERNAL_MISSING',
  'EXTERNAL_STATE_REGRESSED',
  'TERMINAL_RESULT_CONFLICT',
  'EVENT_CONFLICT',
]);

export const reconciliationErrorCodeSchema = z.enum([
  'RECONCILIATION_DISABLED',
  'EXTERNAL_UNAVAILABLE',
  'EXTERNAL_BAD_RESPONSE',
]);

const incidentStatusLiteralSchema = z.enum([
  'NONE',
  'OPEN',
  'RESOLVED',
  'CLOSED',
]);

export const reconcileTaskInputSchema = z.strictObject({
  reason: z.optional(taskText(500)),
});

export const batchReconciliationInputSchema = z.strictObject({
  limit: z.optional(z.int().check(z.minimum(1), z.maximum(50))),
});

export const reconciliationRecordSchema = z.strictObject({
  id: uuidSchema,
  taskId: uuidSchema,
  operationId: uuidSchema,
  actorId: uuidSchema,
  actorLogin: z.nullable(z.string()),
  externalState: reconciliationExternalStateSchema,
  outcome: reconciliationOutcomeSchema,
  discrepancyCode: z.nullable(reconciliationDiscrepancyCodeSchema),
  executionStatusBefore: executionStatusSchema,
  executionStatusAfter: executionStatusSchema,
  deliveryStatusBefore: deliveryStatusSchema,
  deliveryStatusAfter: deliveryStatusSchema,
  incidentStatusBefore: incidentStatusLiteralSchema,
  incidentStatusAfter: incidentStatusLiteralSchema,
  externalExecutionId: z.nullable(uuidSchema),
  externalErrorCode: z.nullable(z.string()),
  reason: z.nullable(z.string()),
  createdAt: z.iso.datetime(),
});

export const reconciliationListSchema = z.array(reconciliationRecordSchema);

export const batchReconciliationItemSchema = z.discriminatedUnion('status', [
  z.strictObject({
    taskId: uuidSchema,
    operationId: uuidSchema,
    status: z.literal('ok'),
    record: reconciliationRecordSchema,
  }),
  z.strictObject({
    taskId: uuidSchema,
    operationId: uuidSchema,
    status: z.literal('error'),
    errorCode: reconciliationErrorCodeSchema,
  }),
  z.strictObject({
    taskId: uuidSchema,
    operationId: uuidSchema,
    status: z.literal('skipped'),
  }),
]);

export const batchReconciliationResponseSchema = z.strictObject({
  checkedCount: z.number(),
  restoredCount: z.number(),
  syncedCount: z.number(),
  unchangedCount: z.number(),
  conflictCount: z.number(),
  failedCount: z.number(),
  skippedCount: z.number(),
  items: z.array(batchReconciliationItemSchema),
});

export type ExternalOperationState = z.infer<
  typeof externalOperationStateSchema
>;
export type ReconciliationExternalState = z.infer<
  typeof reconciliationExternalStateSchema
>;
export type ReconciliationOutcome = z.infer<typeof reconciliationOutcomeSchema>;
export type ReconciliationDiscrepancyCode = z.infer<
  typeof reconciliationDiscrepancyCodeSchema
>;
export type ReconciliationErrorCode = z.infer<
  typeof reconciliationErrorCodeSchema
>;
export type ReconcileTaskInput = z.infer<typeof reconcileTaskInputSchema>;
export type BatchReconciliationInput = z.infer<
  typeof batchReconciliationInputSchema
>;
export type ReconciliationRecord = z.infer<typeof reconciliationRecordSchema>;
export type BatchReconciliationItem = z.infer<
  typeof batchReconciliationItemSchema
>;
export type BatchReconciliationResponse = z.infer<
  typeof batchReconciliationResponseSchema
>;
