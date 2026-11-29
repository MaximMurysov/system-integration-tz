import { createServer } from 'node:http';
import { Buffer } from 'node:buffer';
import { fileURLToPath, URLSearchParams } from 'node:url';
import { setTimeout } from 'node:timers';
import { resolve } from 'node:path';

const modes = [
  'success',
  'temporary',
  'unavailable',
  'permanent',
  'timeout',
  'lost',
  'invalid',
];
export function createDeliveryFixture(controlOrigin) {
  let mode = 'success';
  let received = [];
  return createServer(async (req, res) => {
    const send = (status, body, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
      });
      res.end(body);
    };
    if (req.method === 'GET' && req.url === '/') {
      const options = modes
        .map(
          (value) =>
            `<option value="${value}"${value === mode ? ' selected' : ''}>${value}</option>`,
        )
        .join('');
      const rows = received
        .map((item) => `<li>${item.operationId} · ${item.attemptId}</li>`)
        .join('');
      return send(
        200,
        `<!doctype html><html lang="ru"><meta charset="utf-8"><title>F03: тест доставки</title><h1>Тест доставки F03</h1><p>Режим: ${mode}</p><form method="post" action="/scenario"><label>Сценарий <select name="mode">${options}</select></label><button>Применить и очистить список</button></form><p>temporary и lost воздействуют только на первый запрос. timeout удерживает ответ более 5 секунд.</p><h2>Полученные запросы</h2><ol>${rows}</ol><p><a href="/">Обновить</a></p></html>`,
        'text/html; charset=utf-8',
      );
    }
    if (
      req.method === 'POST' &&
      (req.url === '/scenario' || req.url === '/api/operations')
    ) {
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 16384) return send(413, 'Too large');
          chunks.push(chunk);
        }
      } catch {
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/scenario') {
        if (req.headers.origin !== controlOrigin) return send(403, 'Forbidden');
        const next = new URLSearchParams(raw).get('mode');
        if (!modes.includes(next)) return send(400, 'Invalid mode');
        mode = next;
        received = [];
        res.writeHead(303, { Location: '/' });
        return res.end();
      }
      let input;
      try {
        input = JSON.parse(raw);
      } catch {
        return send(400, 'Invalid JSON');
      }
      const uuid =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (
        !input ||
        typeof input !== 'object' ||
        typeof input.operationId !== 'string' ||
        typeof input.attemptId !== 'string' ||
        !uuid.test(input.operationId) ||
        !uuid.test(input.attemptId)
      )
        return send(400, 'Invalid identifiers');
      received.push({
        operationId: input.operationId,
        attemptId: input.attemptId,
      });
      if (received.length > 100) received.shift();
      if (
        mode === 'unavailable' ||
        (mode === 'temporary' && received.length === 1)
      )
        return send(503, 'Unavailable');
      if (mode === 'permanent') return send(422, 'Rejected');
      if (mode === 'lost' && received.length === 1) return req.socket.destroy();
      if (mode === 'timeout') {
        setTimeout(() => {
          if (!res.destroyed) send(200, '{}', 'application/json');
        }, 6500).unref();
        return;
      }
      if (mode === 'invalid') return send(200, '{}', 'application/json');
      return send(
        202,
        JSON.stringify({
          operationId: input.operationId,
          attemptId: input.attemptId,
          accepted: true,
        }),
        'application/json',
      );
    }
    return send(404, 'Not found');
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const port = Number(process.env.F03_FIXTURE_PORT ?? 15174);
  const origin = process.env.F03_FIXTURE_ORIGIN ?? `http://127.0.0.1:${port}`;
  createDeliveryFixture(origin).listen(
    port,
    process.env.F03_FIXTURE_HOST ?? '127.0.0.1',
  );
}
