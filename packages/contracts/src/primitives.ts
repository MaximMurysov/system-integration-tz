import * as z from 'zod/mini';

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

export const taskText = (maximum: number) =>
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

export const positiveQueryInteger = (maximum: number, fallback: string) =>
  z
    .pipe(
      z._default(z.string().check(z.regex(/^[1-9]\d{0,6}$/)), fallback),
      z.transform(Number),
    )
    .check(z.maximum(maximum));

export const taskSearchSchema = taskText(200);
