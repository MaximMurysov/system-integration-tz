import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  deliveryAckSchema,
  deliveryRequestSchema,
} from '@system-integration/contracts';
import { classifyTransportError } from './retry-policy';

export type DeliveryRequest = {
  operationId: string;
  attemptId: string;
  payload: { title: string; description: string };
};
export type DeliveryResult =
  | { kind: 'ack'; httpStatus: number }
  | { kind: 'retryable' | 'permanent'; errorCode: string; httpStatus?: number };

export class DeliveryClient {
  constructor(
    private readonly url: string,
    private readonly timeoutMs = 5000,
  ) {}
  async send(input: DeliveryRequest): Promise<DeliveryResult> {
    if (!deliveryRequestSchema.safeParse(input).success)
      return { kind: 'permanent', errorCode: 'INVALID_REQUEST' };
    return new Promise((resolve) => {
      let completed = false;
      const finish = (result: DeliveryResult) => {
        if (completed) return;
        completed = true;
        clearTimeout(timer);
        resolve(result);
      };
      const url = new URL(this.url);
      const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const timer = setTimeout(() => {
        finish({ kind: 'retryable', errorCode: 'TIMEOUT' });
        request.destroy();
      }, this.timeoutMs);
      const request = transport(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          agent: false,
        },
        (response) => {
          const status = response.statusCode ?? 0;
          if (status < 100 || status > 599) {
            response.destroy();
            finish({ kind: 'permanent', errorCode: 'INVALID_HTTP_STATUS' });
            return;
          }
          if (status !== 200 && status !== 202) {
            response.destroy();
            const retryable = status === 408 || status === 429 || status >= 500;
            finish({
              kind: retryable ? 'retryable' : 'permanent',
              errorCode: `HTTP_${status}`,
              httpStatus: status,
            });
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 8192) {
              finish({
                kind: 'permanent',
                errorCode: 'ACK_TOO_LARGE',
                httpStatus: status,
              });
              response.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', () =>
            finish({ kind: 'retryable', errorCode: 'NETWORK_ERROR' }),
          );
          response.on('aborted', () =>
            finish({ kind: 'retryable', errorCode: 'NETWORK_ERROR' }),
          );
          response.on('end', () => {
            let value: unknown;
            try {
              value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              finish({
                kind: 'permanent',
                errorCode: 'INVALID_ACK',
                httpStatus: status,
              });
              return;
            }
            const ack = deliveryAckSchema.safeParse(value);
            if (
              !ack.success ||
              ack.data.operationId !== input.operationId ||
              ack.data.attemptId !== input.attemptId
            ) {
              finish({
                kind: 'permanent',
                errorCode: 'INVALID_ACK',
                httpStatus: status,
              });
              return;
            }
            finish({ kind: 'ack', httpStatus: status });
          });
        },
      );
      request.on('upgrade', (_response, socket) => {
        socket.destroy();
        finish({ kind: 'permanent', errorCode: 'UNEXPECTED_UPGRADE' });
      });
      request.on('error', (error: NodeJS.ErrnoException) =>
        finish(classifyTransportError(error.code)),
      );
      request.end(JSON.stringify(input));
    });
  }
}
