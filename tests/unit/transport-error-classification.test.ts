import { createServer, type Server } from 'node:net';
import { randomUUID } from 'node:crypto';
import { DeliveryClient } from '../../apps/worker/dist/delivery-client';

async function withRawHttpResponse<T>(
  response: string | null,
  run: (url: string) => Promise<T>,
): Promise<T> {
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    if (response === null) socket.destroy();
    else socket.end(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    return await run(`http://127.0.0.1:${address.port}/api/operations`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

const request = {
  operationId: randomUUID(),
  attemptId: randomUUID(),
  payload: { title: 'Title', description: 'Description' },
};

it.each([
  ['invalid protocol version', 'HTTP/X.Y 200 OK\r\nContent-Length: 0\r\n\r\n'],
  ['invalid status line', 'HTTP/1.1 20X OK\r\nContent-Length: 0\r\n\r\n'],
  [
    'invalid header line ending',
    'HTTP/1.1 200 OK\r\nX-Test: value\rX\r\nContent-Length: 0\r\n\r\n',
  ],
  ['invalid constant', 'not-http\r\n\r\n'],
  [
    'invalid chunk size',
    'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nnot-a-chunk\r\n',
  ],
])('classifies %s as a permanent HTTP error', async (_name, response) => {
  const result = await withRawHttpResponse(response, (url) =>
    new DeliveryClient(url).send(request),
  );
  expect(result).toEqual({
    kind: 'permanent',
    errorCode: 'INVALID_HTTP_RESPONSE',
  });
});

it('keeps a connection reset retryable', async () => {
  const result = await withRawHttpResponse(null, (url) =>
    new DeliveryClient(url).send(request),
  );
  expect(result).toEqual({ kind: 'retryable', errorCode: 'NETWORK_ERROR' });
});

it.each([
  'HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort',
  'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nabc',
])('keeps an incomplete HTTP response retryable', async (response) => {
  const result = await withRawHttpResponse(response, (url) =>
    new DeliveryClient(url).send(request),
  );
  expect(result).toEqual({ kind: 'retryable', errorCode: 'NETWORK_ERROR' });
});
