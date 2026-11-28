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
