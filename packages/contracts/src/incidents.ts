import * as z from 'zod/mini';
import {
  deliveryStatusSchema,
  executionStatusSchema,
  positiveQueryInteger,
  taskSearchSchema,
  taskText,
  uuidSchema,
} from './primitives';
import { reconciliationRecordSchema } from './reconciliation';

export const incidentStatusSchema = z.enum([
  'NONE',
  'OPEN',
  'RESOLVED',
  'CLOSED',
]);
export const queueIncidentStatusSchema = z.enum(['OPEN', 'RESOLVED', 'CLOSED']);
export const incidentReasonCodeSchema = z.enum([
  'DELIVERY_FAILED',
  'PROTOCOL_CONFLICT',
]);
export const incidentAuditActionSchema = z.enum([
  'INCIDENT_OPENED',
  'MANUAL_RETRY',
  'INCIDENT_CLOSED',
  'INCIDENT_RESOLVED',
]);
export const deliveryAttemptTriggerSchema = z.enum(['AUTOMATIC', 'MANUAL']);
export const incidentConflictCodeSchema = z.enum([
  'EXECUTION_ALREADY_CONFIRMED',
  'INCIDENT_CLOSED',
  'INCIDENT_ALREADY_CLOSED',
  'INCIDENT_NOT_OPEN',
  'DELIVERY_ALREADY_ACTIVE',
  'ALREADY_DELIVERED',
]);

export const incidentReasonSchema = taskText(500);

export const closeIncidentSchema = z.strictObject({
  reason: incidentReasonSchema,
});
export const manualRetrySchema = z.strictObject({
  reason: z.optional(incidentReasonSchema),
});

export const incidentListQuerySchema = z.strictObject({
  page: positiveQueryInteger(100_000, '1'),
  pageSize: positiveQueryInteger(100, '20'),
  incidentStatus: z._default(queueIncidentStatusSchema, 'OPEN'),
  reasonCode: z.optional(incidentReasonCodeSchema),
  executionStatus: z.optional(executionStatusSchema),
  deliveryStatus: z.optional(deliveryStatusSchema),
  search: z.optional(taskSearchSchema),
});

export const incidentSummarySchema = z.strictObject({
  taskId: uuidSchema,
  operationId: uuidSchema,
  ownerId: uuidSchema,
  title: z.string(),
  executionStatus: executionStatusSchema,
  deliveryStatus: deliveryStatusSchema,
  incidentStatus: incidentStatusSchema,
  incidentReasonCode: z.nullable(incidentReasonCodeSchema),
  attemptCount: z.number(),
  lastErrorCode: z.nullable(z.string()),
  incidentOpenedAt: z.nullable(z.iso.datetime()),
  incidentResolvedAt: z.nullable(z.iso.datetime()),
  incidentClosedAt: z.nullable(z.iso.datetime()),
  incidentClosedById: z.nullable(uuidSchema),
  incidentCloseReason: z.nullable(z.string()),
  confirmedAt: z.nullable(z.iso.datetime()),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const incidentListSchema = z.strictObject({
  items: z.array(incidentSummarySchema),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
});

export const incidentAuditEntrySchema = z.strictObject({
  id: uuidSchema,
  action: incidentAuditActionSchema,
  actorId: z.nullable(uuidSchema),
  actorLogin: z.nullable(z.string()),
  reason: z.nullable(z.string()),
  deliveryStatusBefore: deliveryStatusSchema,
  deliveryStatusAfter: deliveryStatusSchema,
  executionStatusSnapshot: executionStatusSchema,
  incidentStatusBefore: incidentStatusSchema,
  incidentStatusAfter: incidentStatusSchema,
  createdAt: z.iso.datetime(),
});

export const incidentProtocolErrorSchema = z.strictObject({
  id: uuidSchema,
  eventId: uuidSchema,
  version: z.number(),
  reasonCode: z.enum([
    'EVENT_ID_CONFLICT',
    'VERSION_CONFLICT',
    'UNKNOWN_OPERATION',
  ]),
  receivedAt: z.iso.datetime(),
});

export const incidentDetailRecordSchema = z.strictObject({
  ...incidentSummarySchema.shape,
  description: z.string(),
  externalExecutionId: z.nullable(uuidSchema),
  externalErrorCode: z.nullable(z.string()),
  canManualRetry: z.boolean(),
  canCloseIncident: z.boolean(),
});

export const incidentDetailSchema = z.strictObject({
  incident: incidentDetailRecordSchema,
  auditLog: z.array(incidentAuditEntrySchema),
  protocolErrors: z.array(incidentProtocolErrorSchema),
  reconciliations: z.array(reconciliationRecordSchema),
});

export const reconcileTaskResponseSchema = z.strictObject({
  record: reconciliationRecordSchema,
  detail: incidentDetailSchema,
});

export type IncidentStatus = z.infer<typeof incidentStatusSchema>;
export type QueueIncidentStatus = z.infer<typeof queueIncidentStatusSchema>;
export type IncidentReasonCode = z.infer<typeof incidentReasonCodeSchema>;
export type IncidentAuditAction = z.infer<typeof incidentAuditActionSchema>;
export type DeliveryAttemptTrigger = z.infer<
  typeof deliveryAttemptTriggerSchema
>;
export type IncidentConflictCode = z.infer<typeof incidentConflictCodeSchema>;
export type CloseIncidentInput = z.infer<typeof closeIncidentSchema>;
export type ManualRetryInput = z.infer<typeof manualRetrySchema>;
export type IncidentListQuery = z.infer<typeof incidentListQuerySchema>;
export type IncidentSummary = z.infer<typeof incidentSummarySchema>;
export type IncidentList = z.infer<typeof incidentListSchema>;
export type IncidentAuditEntry = z.infer<typeof incidentAuditEntrySchema>;
export type IncidentProtocolError = z.infer<typeof incidentProtocolErrorSchema>;
export type IncidentDetail = z.infer<typeof incidentDetailSchema>;
export type ReconcileTaskResponse = z.infer<typeof reconcileTaskResponseSchema>;
