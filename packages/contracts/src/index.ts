import * as z from 'zod/mini';

export const livenessSchema = z.object({ status: z.literal('ok') });
export const readinessSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), database: z.literal('up') }),
  z.object({ status: z.literal('unavailable'), database: z.literal('down') }),
]);

export type Liveness = z.infer<typeof livenessSchema>;
export type Readiness = z.infer<typeof readinessSchema>;

export const roleSchema = z.enum(['INITIATOR', 'OPERATOR']);
export const loginSchema = z.strictObject({
  login: z.string().check(
    z.minLength(1),
    z.maxLength(128),
    z.refine((login) => !login.includes('\u0000')),
  ),
  password: z.string().check(z.minLength(1), z.maxLength(1024)),
});
export const authSessionSchema = z.strictObject({
  user: z.strictObject({
    id: z.uuid(),
    login: z.string(),
    role: roleSchema,
  }),
  csrfToken: z.string().check(z.regex(/^[A-Za-z0-9_-]{43}$/)),
});
export type Role = z.infer<typeof roleSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type AuthSession = z.infer<typeof authSessionSchema>;
export type AuthUser = AuthSession['user'];

export const uuidSchema = z.uuid();
export const executionStatusSchema = z.enum([
  'NOT_CONFIRMED',
  'SUCCEEDED',
  'REJECTED',
]);
export const deliveryStatusSchema = z.enum([
  'PENDING',
  'SENDING',
  'RETRY_WAIT',
  'DELIVERED',
  'FAILED',
]);
export const deliveryRequestSchema = z.strictObject({
  operationId: uuidSchema,
  attemptId: uuidSchema,
  payload: z.strictObject({ title: z.string(), description: z.string() }),
});
export const deliveryAckSchema = z.strictObject({
  operationId: uuidSchema,
  attemptId: uuidSchema,
  accepted: z.literal(true),
});
export const externalEventSchema = z.discriminatedUnion('status', [
  z.strictObject({
    eventId: uuidSchema,
    operationId: uuidSchema,
    version: z.literal(1),
    status: z.literal('ACCEPTED'),
    occurredAt: z.iso.datetime(),
  }),
  z.strictObject({
    eventId: uuidSchema,
    operationId: uuidSchema,
    version: z.literal(2),
    status: z.literal('SUCCEEDED'),
    occurredAt: z.iso.datetime(),
    result: z.strictObject({ executionId: uuidSchema }),
  }),
  z.strictObject({
    eventId: uuidSchema,
    operationId: uuidSchema,
    version: z.literal(2),
    status: z.literal('REJECTED'),
    occurredAt: z.iso.datetime(),
    result: z.strictObject({ code: z.literal('REJECTED_BY_SCENARIO') }),
  }),
]);
export type ExternalEvent = z.infer<typeof externalEventSchema>;
export const inboxAckSchema = z.strictObject({
  status: z.enum(['applied', 'duplicate', 'stale']),
});
export type InboxAck = z.infer<typeof inboxAckSchema>;
const taskText = (maximum: number) =>
  z
    .pipe(
      z.string().check(
        z.maxLength(32_768),
        z.refine(
          (value) =>
            !value.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(value),
        ),
      ),
      z.transform((value) =>
        value.normalize('NFC').replace(/\r\n?/g, '\n').trim(),
      ),
    )
    .check(z.minLength(1), z.maxLength(maximum));
export const createTaskSchema = z.strictObject({
  title: taskText(200),
  description: taskText(2000),
});
export type CreateTaskInput = z.infer<typeof createTaskSchema>;
const positiveQueryInteger = (maximum: number, fallback: string) =>
  z
    .pipe(
      z._default(z.string().check(z.regex(/^[1-9]\d{0,6}$/)), fallback),
      z.transform(Number),
    )
    .check(z.maximum(maximum));
export const taskSearchSchema = taskText(200);
export const taskListQuerySchema = z.strictObject({
  page: positiveQueryInteger(100_000, '1'),
  pageSize: positiveQueryInteger(100, '20'),
  search: z.optional(taskSearchSchema),
  executionStatus: z.optional(executionStatusSchema),
  deliveryStatus: z.optional(deliveryStatusSchema),
  ownerId: z.optional(uuidSchema),
});
export type TaskListQuery = z.infer<typeof taskListQuerySchema>;
export const taskSchema = z.strictObject({
  id: uuidSchema,
  operationId: uuidSchema,
  ownerId: uuidSchema,
  title: z.string(),
  description: z.string(),
  executionStatus: executionStatusSchema,
  deliveryStatus: deliveryStatusSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Task = z.infer<typeof taskSchema>;
export const taskListSchema = z.strictObject({
  items: z.array(taskSchema),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
});
export const taskHistorySchema = z.array(
  z.discriminatedUnion('eventType', [
    z.strictObject({
      id: uuidSchema,
      taskId: uuidSchema,
      eventType: z.literal('TASK_CREATED'),
      authorId: uuidSchema,
      createdAt: z.iso.datetime(),
    }),
    z.strictObject({
      id: uuidSchema,
      taskId: uuidSchema,
      eventType: z.literal('EXTERNAL_ACCEPTED'),
      externalEventId: uuidSchema,
      version: z.literal(1),
      occurredAt: z.iso.datetime(),
      createdAt: z.iso.datetime(),
    }),
    z.strictObject({
      id: uuidSchema,
      taskId: uuidSchema,
      eventType: z.literal('EXECUTION_SUCCEEDED'),
      externalEventId: uuidSchema,
      version: z.literal(2),
      executionId: uuidSchema,
      occurredAt: z.iso.datetime(),
      createdAt: z.iso.datetime(),
    }),
    z.strictObject({
      id: uuidSchema,
      taskId: uuidSchema,
      eventType: z.literal('EXECUTION_REJECTED'),
      externalEventId: uuidSchema,
      version: z.literal(2),
      errorCode: z.string(),
      occurredAt: z.iso.datetime(),
      createdAt: z.iso.datetime(),
    }),
  ]),
);
export type TaskHistoryEvent = z.infer<typeof taskHistorySchema>[number];
export const deliveryAttemptsSchema = z.array(
  z.strictObject({
    id: uuidSchema,
    attemptNumber: z.number(),
    status: z.enum([
      'IN_PROGRESS',
      'ACKNOWLEDGED',
      'RETRYABLE_ERROR',
      'PERMANENT_ERROR',
      'LEASE_EXPIRED',
    ]),
    startedAt: z.iso.datetime(),
    finishedAt: z.nullable(z.iso.datetime()),
    httpStatus: z.nullable(z.number()),
    errorCode: z.nullable(z.string()),
  }),
);
