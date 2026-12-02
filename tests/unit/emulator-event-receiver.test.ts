import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { resolve } from 'node:path';

it('continues receiving events after a client aborts an incomplete request', async () => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  const child = spawn(
    process.execPath,
    [resolve('tests/fixtures/emulator-event-receiver.mjs')],
    {
      env: {
        ...process.env,
        F04_RECEIVER_HOST: '127.0.0.1',
        F04_RECEIVER_PORT: String(port),
      },
      stdio: 'ignore',
    },
  );
  const base = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 5000;
    let ready = false;
    while (Date.now() < deadline && !ready) {
      try {
        ready = (
          await fetch(`${base}/health`, { signal: AbortSignal.timeout(300) })
        ).ok;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    }
    expect(ready).toBe(true);
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write(
      `POST /events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 1000\r\nExpect: 100-continue\r\n\r\n`,
    );
    const [message] = await once(socket, 'data');
    expect(String(message)).toContain('100 Continue');
    await new Promise<void>((resolve) =>
      socket.write('{', () => {
        socket.destroy();
        resolve();
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(child.exitCode).toBeNull();
    const sent = await fetch(`${base}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: 'after-abort' }),
    });
    expect(sent.status).toBe(204);
    expect(await (await fetch(`${base}/api/events`)).json()).toEqual([
      { eventId: 'after-abort' },
    ]);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  }
});
