import { createHmac } from 'node:crypto';
import {
  emulatorControlStateSchema,
  setEmulatorScenarioResponseSchema,
  type EmulatorControlState,
  type SetEmulatorScenarioInput,
  type SetEmulatorScenarioResponse,
} from '@system-integration/contracts';
import type { EmulatorControlConfig } from './emulator-control-config';

const requestTimeoutMs = 3000;
const maxResponseBytes = 128 * 1024;

export type EmulatorControlClientErrorCode =
  'EXTERNAL_UNAVAILABLE' | 'EXTERNAL_BAD_RESPONSE';

export class EmulatorControlClientError extends Error {
  constructor(public readonly code: EmulatorControlClientErrorCode) {
    super(code);
  }
}

function signControlRequest(
  secret: string,
  timestamp: string,
  method: 'GET' | 'POST',
  path: string,
  rawBody = '',
): string {
  const payload =
    method === 'GET'
      ? `${timestamp}.GET.${path}`
      : `${timestamp}.${method}.${path}.${rawBody}`;
  const digest = createHmac('sha256', secret)
    .update(payload, 'utf8')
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
      throw new EmulatorControlClientError('EXTERNAL_BAD_RESPONSE');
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
        throw new EmulatorControlClientError('EXTERNAL_BAD_RESPONSE');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof EmulatorControlClientError) throw error;
    throw new EmulatorControlClientError('EXTERNAL_UNAVAILABLE');
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export class EmulatorControlClient {
  constructor(
    private readonly config: EmulatorControlConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async fetchState(): Promise<EmulatorControlState> {
    const json = await this.requestJson('GET', '/state');
    const parsed = emulatorControlStateSchema.safeParse(json);
    if (!parsed.success) {
      throw new EmulatorControlClientError('EXTERNAL_BAD_RESPONSE');
    }
    return parsed.data;
  }

  async setScenario(
    input: SetEmulatorScenarioInput,
  ): Promise<SetEmulatorScenarioResponse> {
    const json = await this.requestJson(
      'POST',
      '/scenarios',
      JSON.stringify(input),
    );
    const parsed = setEmulatorScenarioResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new EmulatorControlClientError('EXTERNAL_BAD_RESPONSE');
    }
    return parsed.data;
  }

  private async requestJson(
    method: 'GET' | 'POST',
    suffix: '/state' | '/scenarios',
    rawBody?: string,
  ): Promise<unknown> {
    if (!this.config.enabled) {
      throw new EmulatorControlClientError('EXTERNAL_UNAVAILABLE');
    }
    const timestamp = String(Math.floor(Date.now() / 1000));
    const path = `/api/control${suffix}`;
    const signature = signControlRequest(
      this.config.secret,
      timestamp,
      method,
      path,
      rawBody ?? '',
    );

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Control-Timestamp': timestamp,
      'X-Control-Signature': signature,
    };
    if (rawBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.url}${suffix}`, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
        headers,
        body: rawBody,
      });
    } catch {
      throw new EmulatorControlClientError('EXTERNAL_UNAVAILABLE');
    }

    if (response.status >= 500) {
      await cancelBody(response);
      throw new EmulatorControlClientError('EXTERNAL_UNAVAILABLE');
    }
    if (response.status !== 200) {
      await cancelBody(response);
      throw new EmulatorControlClientError('EXTERNAL_BAD_RESPONSE');
    }

    const bytes = await readLimitedBytes(response);
    try {
      return JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      );
    } catch {
      throw new EmulatorControlClientError('EXTERNAL_BAD_RESPONSE');
    }
  }
}
