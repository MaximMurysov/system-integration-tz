import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAcceptanceControl } from './acceptance-control.mjs';
import { request } from 'node:http';

test('control accepts only fixed actions from its own origin', async () => {
  const calls = [];
  const server = createAcceptanceControl(
    'http://127.0.0.1:15175',
    async (args) => calls.push(args),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const post = (path, origin) =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port: server.address().port,
            path,
            method: 'POST',
            headers: { Host: '127.0.0.1:15175', Origin: origin },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        );
        req.on('error', reject);
        req.end();
      });
    assert.equal(await post('/kill', 'http://bad.test'), 403);
    assert.equal(await post('/unknown', 'http://127.0.0.1:15175'), 404);
    assert.equal(await post('/kill', 'http://127.0.0.1:15175'), 200);
    assert.deepEqual(calls, [['kill', '-s', 'SIGKILL', 'worker']]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
