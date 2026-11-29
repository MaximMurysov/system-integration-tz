import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { DeliveryClient } from '../../apps/worker/dist/delivery-client';

it('accepts only a matching ACK from a real HTTP endpoint', async () => {
  const operationId = randomUUID();
  const attemptId = randomUUID();
  const server = createServer((_req, res) => {
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ operationId, attemptId, accepted: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    const client = new DeliveryClient(
      `http://127.0.0.1:${address.port}/api/operations`,
    );
    expect(
      await client.send({
        operationId,
        attemptId,
        payload: { title: 'T', description: 'D' },
      }),
    ).toEqual({ kind: 'ack', httpStatus: 202 });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

it('closes unfinished error bodies and rejects protocol upgrades permanently', async () => {
  const sockets = new Set<Socket>();
  let upgradeRequests = 0;
  const server = createServer((req, res) => {
    sockets.add(req.socket as Socket);
    if (req.url === '/upgrade') {
      upgradeRequests++;
      res.writeHead(101, { Upgrade: 'websocket', Connection: 'Upgrade' });
      res.flushHeaders();
      return;
    }
    if (req.url === '/invalid-status') {
      res.writeHead(600);
      res.write('pending');
      return;
    }
    res.writeHead(503);
    res.write('pending');
  });
  server.on('upgrade', (_req, socket) => {
    upgradeRequests++;
    sockets.add(socket as Socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    const base = `http://127.0.0.1:${address.port}`;
    const body = {
      operationId: randomUUID(),
      attemptId: randomUUID(),
      payload: { title: 'T', description: 'D' },
    };
    expect(
      await new DeliveryClient(`${base}/error`, 200).send(body),
    ).toMatchObject({ kind: 'retryable', errorCode: 'HTTP_503' });
    const deadline = Date.now() + 300;
    while (
      [...sockets].some((socket) => !socket.destroyed) &&
      Date.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect([...sockets].every((socket) => socket.destroyed)).toBe(true);
    expect(
      await new DeliveryClient(`${base}/invalid-status`, 100).send(body),
    ).toMatchObject({ kind: 'permanent', errorCode: 'INVALID_HTTP_STATUS' });
    const invalidStatusDeadline = Date.now() + 300;
    while (
      [...sockets].some((socket) => !socket.destroyed) &&
      Date.now() < invalidStatusDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect([...sockets].every((socket) => socket.destroyed)).toBe(true);
    expect(
      await new DeliveryClient(`${base}/upgrade`, 200).send(body),
    ).toMatchObject({ kind: 'permanent', errorCode: 'UNEXPECTED_UPGRADE' });
    expect(upgradeRequests).toBe(1);
    const upgradeDeadline = Date.now() + 300;
    while (
      [...sockets].some((socket) => !socket.destroyed) &&
      Date.now() < upgradeDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect([...sockets].every((socket) => socket.destroyed)).toBe(true);
  } finally {
    server.closeAllConnections();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('rejects redirects and invalid ACKs and times out while reading a body', async () => {
  const operationId = randomUUID();
  const attemptId = randomUUID();
  const server = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/ok' });
      res.end();
      return;
    }
    if (req.url === '/invalid') {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          operationId,
          attemptId: randomUUID(),
          accepted: true,
        }),
      );
      return;
    }
    if (req.url === '/large') {
      res.writeHead(200);
      res.end('x'.repeat(8193));
      return;
    }
    if (req.url === '/bad-request') {
      res.writeHead(422);
      res.end();
      return;
    }
    if (req.url === '/headers') return;
    res.writeHead(200);
    res.write('{');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    const request = {
      operationId,
      attemptId,
      payload: { title: 'T', description: 'D' },
    };
    const url = `http://127.0.0.1:${address.port}`;
    expect(
      await new DeliveryClient(`${url}/redirect`).send(request),
    ).toMatchObject({ kind: 'permanent', errorCode: 'HTTP_302' });
    expect(
      await new DeliveryClient(`${url}/invalid`).send(request),
    ).toMatchObject({ kind: 'permanent', errorCode: 'INVALID_ACK' });
    expect(
      await new DeliveryClient(`${url}/large`).send(request),
    ).toMatchObject({ kind: 'permanent', errorCode: 'ACK_TOO_LARGE' });
    expect(
      await new DeliveryClient(`${url}/bad-request`).send(request),
    ).toMatchObject({ kind: 'permanent', errorCode: 'HTTP_422' });
    expect(
      await new DeliveryClient(`${url}/hang`, 100).send(request),
    ).toMatchObject({ kind: 'retryable', errorCode: 'TIMEOUT' });
    expect(
      await new DeliveryClient(`${url}/headers`, 100).send(request),
    ).toMatchObject({ kind: 'retryable', errorCode: 'TIMEOUT' });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

it.each([421, 407, 600])(
  'does not retry or misclassify HTTP %i',
  async (status) => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.writeHead(status);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing port');
      const result = await new DeliveryClient(
        `http://127.0.0.1:${address.port}/api/operations`,
      ).send({
        operationId: randomUUID(),
        attemptId: randomUUID(),
        payload: { title: 'T', description: 'D' },
      });
      expect(requests).toBe(1);
      expect(result).toMatchObject({
        kind: 'permanent',
        errorCode: status === 600 ? 'INVALID_HTTP_STATUS' : `HTTP_${status}`,
      });
      if (status === 600) expect(result).not.toHaveProperty('httpStatus');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

it.each([
  [408, 'retryable'],
  [429, 'retryable'],
  [500, 'retryable'],
  [400, 'permanent'],
  [401, 'permanent'],
  [403, 'permanent'],
  [404, 'permanent'],
  [409, 'permanent'],
  [422, 'permanent'],
] as const)('classifies HTTP %i as %s', async (status, kind) => {
  const server = createServer((_req, res) => {
    res.writeHead(status);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    const result = await new DeliveryClient(
      `http://127.0.0.1:${address.port}/api/operations`,
    ).send({
      operationId: randomUUID(),
      attemptId: randomUUID(),
      payload: { title: 'T', description: 'D' },
    });
    expect(result).toMatchObject({ kind, httpStatus: status });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
