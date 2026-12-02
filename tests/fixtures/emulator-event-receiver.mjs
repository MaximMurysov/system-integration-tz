import { createServer } from 'node:http';
import { Buffer } from 'node:buffer';

// A disposable acceptance fixture; the emulator owns the durable event log.
const events = [];
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'POST' && req.url === '/events') {
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      events.push(event);
      if (events.length > 1000) events.shift();
      return res.writeHead(204).end();
    } catch {
      if (!res.destroyed && !res.headersSent) res.writeHead(400).end();
      return;
    }
  }
  if (req.method === 'GET' && req.url === '/health')
    return res.writeHead(200).end('ok');
  if (req.method === 'GET' && req.url === '/api/events') {
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify(events));
  }
  if (req.method === 'GET' && req.url === '/') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(
      `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Приёмник событий</title><main><h1>Приёмник событий эмулятора</h1><p>История временная; журнал эмулятора хранится в его БД.</p><button id="refresh">Обновить</button><pre id="events"></pre></main><script>document.getElementById('refresh').onclick=async()=>{document.getElementById('events').textContent=JSON.stringify(await (await fetch('/api/events')).json(),null,2)};document.getElementById('refresh').click()</script></html>`,
    );
  }
  return res.writeHead(404).end();
});

server.listen(
  Number(process.env.F04_RECEIVER_PORT ?? 15176),
  process.env.F04_RECEIVER_HOST ?? '127.0.0.1',
);
