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
export const executionStatusSchema = z.enum(['NOT_CONFIRMED']);
export const deliveryStatusSchema = z.enum(['PENDING']);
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
  z.strictObject({
    id: uuidSchema,
    taskId: uuidSchema,
    eventType: z.literal('TASK_CREATED'),
    authorId: uuidSchema,
    createdAt: z.iso.datetime(),
  }),
);
