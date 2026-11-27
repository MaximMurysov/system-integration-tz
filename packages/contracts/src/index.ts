import * as z from 'zod/mini';

export const livenessSchema = z.object({ status: z.literal('ok') });
export const readinessSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), database: z.literal('up') }),
  z.object({ status: z.literal('unavailable'), database: z.literal('down') }),
]);

export type Liveness = z.infer<typeof livenessSchema>;
export type Readiness = z.infer<typeof readinessSchema>;
