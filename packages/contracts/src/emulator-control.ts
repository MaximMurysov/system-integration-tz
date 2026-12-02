import * as z from 'zod/mini';
import { deliveryStatusSchema, uuidSchema } from './primitives';

export const emulatorFaultModeSchema = z.enum([
  'NORMAL',
  'UNAVAILABLE',
  'DROP_RESPONSE',
  'DUPLICATE_EVENT',
  'DELAYED_EVENT',
  'OUT_OF_ORDER',
  'REJECT_OPERATION',
]);

export const emulatorOperationStatusSchema = z.enum([
  'ACCEPTED',
  'SUCCEEDED',
  'REJECTED',
]);

export const emulatorControlErrorCodeSchema = z.enum([
  'EMULATOR_CONTROL_DISABLED',
  'EXTERNAL_UNAVAILABLE',
  'EXTERNAL_BAD_RESPONSE',
]);

export const setEmulatorScenarioInputSchema = z.strictObject({
  mode: emulatorFaultModeSchema,
  count: z.int().check(z.minimum(1), z.maximum(100)),
  delayMs: z.int().check(z.minimum(0), z.maximum(3_600_000)),
});

export const setEmulatorScenarioResponseSchema = z.strictObject({
  configured: z.literal(true),
});

export const emulatorScenarioSummarySchema = z.strictObject({
  id: uuidSchema,
  mode: emulatorFaultModeSchema,
  remaining: z.int().check(z.minimum(0)),
  delayMs: z.int().check(z.minimum(0)),
  createdAt: z.iso.datetime(),
});

export const emulatorOperationSummarySchema = z.strictObject({
  operationId: uuidSchema,
  title: z.string(),
  status: emulatorOperationStatusSchema,
  scenario: emulatorFaultModeSchema,
  executionCount: z.int().check(z.minimum(0)),
  createdAt: z.iso.datetime(),
});

export const emulatorExecutionSummarySchema = z.strictObject({
  executionId: uuidSchema,
  operationId: uuidSchema,
  executedAt: z.iso.datetime(),
});

export const emulatorEventDeliverySummarySchema = z.strictObject({
  id: uuidSchema,
  status: deliveryStatusSchema,
  attempts: z.int().check(z.minimum(0)),
});

export const emulatorEventSummarySchema = z.strictObject({
  eventId: uuidSchema,
  operationId: uuidSchema,
  version: z.int().check(z.minimum(1)),
  status: emulatorOperationStatusSchema,
  occurredAt: z.iso.datetime(),
  deliveries: z.array(emulatorEventDeliverySummarySchema),
});

export const emulatorControlStateSchema = z.strictObject({
  totals: z.strictObject({
    operations: z.int().check(z.minimum(0)),
    executions: z.int().check(z.minimum(0)),
    events: z.int().check(z.minimum(0)),
  }),
  activeScenario: z.nullable(emulatorScenarioSummarySchema),
  recentScenarios: z.array(emulatorScenarioSummarySchema),
  recentOperations: z.array(emulatorOperationSummarySchema),
  recentExecutions: z.array(emulatorExecutionSummarySchema),
  recentEvents: z.array(emulatorEventSummarySchema),
});

export type EmulatorFaultMode = z.infer<typeof emulatorFaultModeSchema>;
export type EmulatorOperationStatus = z.infer<
  typeof emulatorOperationStatusSchema
>;
export type EmulatorControlErrorCode = z.infer<
  typeof emulatorControlErrorCodeSchema
>;
export type SetEmulatorScenarioInput = z.infer<
  typeof setEmulatorScenarioInputSchema
>;
export type SetEmulatorScenarioResponse = z.infer<
  typeof setEmulatorScenarioResponseSchema
>;
export type EmulatorScenarioSummary = z.infer<
  typeof emulatorScenarioSummarySchema
>;
export type EmulatorOperationSummary = z.infer<
  typeof emulatorOperationSummarySchema
>;
export type EmulatorExecutionSummary = z.infer<
  typeof emulatorExecutionSummarySchema
>;
export type EmulatorEventSummary = z.infer<typeof emulatorEventSummarySchema>;
export type EmulatorControlState = z.infer<typeof emulatorControlStateSchema>;
