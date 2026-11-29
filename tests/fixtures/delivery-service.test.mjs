import { test } from 'node:test';
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDeliveryFixture } from './delivery-service.mjs';
import { connect } from 'node:net';

test('fixture can switch scenarios and preserves the request identifiers', async () => {
  const server = createDeliveryFixture('http://control.test');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const selected = await fetch(`${url}/scenario`, {
      method: 'POST',
      headers: { Origin: 'http://control.test' },
      body: 'mode=temporary',
      redirect: 'manual',
    });
    assert.equal(selected.status, 303);
    const body = {
      operationId: randomUUID(),
      attemptId: randomUUID(),
      payload: { title: 'T', description: 'D' },
    };
    const send = () =>
      fetch(`${url}/api/operations`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
    assert.equal((await send()).status, 503);
    const response = await send();
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {
      operationId: body.operationId,
      attemptId: body.attemptId,
      accepted: true,
    });
    assert.equal(
      (await fetch(`${url}/scenario`, { method: 'POST', body: 'mode=success' }))
        .status,
      403,
    );
    const large = {
      ...body,
      payload: { title: 'T', description: '\u0001'.repeat(1999) },
    };
    assert.ok(Buffer.byteLength(JSON.stringify(large)) > 8192);
    const largeResponse = await fetch(`${url}/api/operations`, {
      method: 'POST',
      body: JSON.stringify(large),
    });
    assert.equal(largeResponse.status, 202);
    assert.equal(
      (
        await fetch(`${url}/api/operations`, {
          method: 'POST',
          body: 'x'.repeat(16385),
        })
      ).status,
      413,
    );
    const receivedPartial = new Promise((resolve) =>
      server.once('request', (req) => req.once('data', resolve)),
    );
    const socket = connect(server.address().port, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write(
      'POST /api/operations HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{',
    );
    await receivedPartial;
    socket.destroy();
    assert.equal((await send()).status, 202);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
