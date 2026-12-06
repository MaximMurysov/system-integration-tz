import { createHmac } from 'node:crypto';
import {
  externalOperationStateSchema,
  type ExternalOperationState,
} from '@system-integration/contracts';
import type { ReconciliationConfig } from './reconciliation-config';

const requestTimeoutMs = 3000;
const maxResponseBytes = 16 * 1024;

export type ReconciliationClientErrorCode =
  'EXTERNAL_UNAVAILABLE' | 'EXTERNAL_BAD_RESPONSE';

export class ReconciliationClientError extends Error {
  constructor(public readonly code: ReconciliationClientErrorCode) {
    super(code);
  }
}

export function signReconciliationRequest(
  secret: string,
  timestamp: string,
  operationId: string,
): string {
  const path = `/api/operations/${operationId.toLowerCase()}`;
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.GET.${path}`)
    .digest('hex');
  return `sha256=${digest}`;
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function readLimitedBytes(response: Response): Promise<Uint8Array> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxResponseBytes) {
      await cancelBody(response);
      throw new ReconciliationClientError('EXTERNAL_BAD_RESPONSE');
    }
  }
  if (!response.body) {
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxResponseBytes) {
        await reader.cancel();
        throw new ReconciliationClientError('EXTERNAL_BAD_RESPONSE');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ReconciliationClientError) throw error;
    throw new ReconciliationClientError('EXTERNAL_UNAVAILABLE');
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export class ReconciliationClient {
  constructor(
    private readonly config: ReconciliationConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async fetchOperationState(
    operationId: string,
    budgetSignal?: AbortSignal,
  ): Promise<ExternalOperationState> {
    if (!this.config.enabled) {
      throw new ReconciliationClientError('EXTERNAL_UNAVAILABLE');
    }
    const normalizedId = operationId.toLowerCase();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signReconciliationRequest(
      this.config.secret,
      timestamp,
      normalizedId,
    );

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.url}/${normalizedId}`, {
        method: 'GET',
        redirect: 'manual',
        signal: budgetSignal
          ? AbortSignal.any([
              budgetSignal,
              AbortSignal.timeout(requestTimeoutMs),
            ])
          : AbortSignal.timeout(requestTimeoutMs),
        headers: {
          Accept: 'application/json',
          'X-Reconciliation-Timestamp': timestamp,
          'X-Reconciliation-Signature': signature,
        },
      });
    } catch {
      throw new ReconciliationClientError('EXTERNAL_UNAVAILABLE');
    }

    if (response.status >= 500) {
      await cancelBody(response);
      throw new ReconciliationClientError('EXTERNAL_UNAVAILABLE');
    }
    if (response.status !== 200) {
      await cancelBody(response);
      throw new ReconciliationClientError('EXTERNAL_BAD_RESPONSE');
    }

    const bytes = await readLimitedBytes(response);
    let json: unknown;
    try {
      json = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      );
    } catch {
      throw new ReconciliationClientError('EXTERNAL_BAD_RESPONSE');
    }

    const parsed = externalOperationStateSchema.safeParse(json);
    if (!parsed.success) {
      throw new ReconciliationClientError('EXTERNAL_BAD_RESPONSE');
    }
    const data = parsed.data;
    if (data.operationId.toLowerCase() !== normalizedId) {
      throw new ReconciliationClientError('EXTERNAL_BAD_RESPONSE');
    }
    if (
      data.state !== 'NOT_FOUND' &&
      data.acceptedEvent.operationId.toLowerCase() !== normalizedId
    ) {
      throw new ReconciliationClientError('EXTERNAL_BAD_RESPONSE');
    }
    if (
      (data.state === 'SUCCEEDED' || data.state === 'REJECTED') &&
      (data.terminalEvent.operationId.toLowerCase() !== normalizedId ||
        data.acceptedEvent.eventId.toLowerCase() ===
          data.terminalEvent.eventId.toLowerCase())
    ) {
      throw new ReconciliationClientError('EXTERNAL_BAD_RESPONSE');
    }
    return data;
  }
}
