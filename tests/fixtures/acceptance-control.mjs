import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, URL } from 'node:url';
import { resolve } from 'node:path';

const run = promisify(execFile);
const actions = {
  kill: ['kill', '-s', 'SIGKILL', 'worker'],
  start: ['up', '-d', 'worker'],
  database: ['restart', 'main-db'],
};

export function createAcceptanceControl(origin, execute) {
  const expectedHost = new URL(origin).host;
  return createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    };
    if (req.headers.host !== expectedHost) return send(403, 'Forbidden');
    if (req.method === 'GET' && req.url === '/') {
      return send(
        200,
        '<!doctype html><html lang="ru"><meta charset="utf-8"><title>F03: управление стендом</title><h1>Управление стендом F03</h1><p>Кнопки действуют только на выделенный стенд приёмки.</p><form method="post" action="/kill"><button>Аварийно остановить Worker</button></form><form method="post" action="/start"><button>Запустить Worker</button></form><form method="post" action="/database"><button>Перезапустить PostgreSQL</button></form><p><a href="http://127.0.0.1:15174/">Сценарии доставки</a> · <a href="http://127.0.0.1:15173/">Приложение</a></p></html>',
      );
    }
    if (req.method !== 'POST' || req.headers.origin !== origin)
      return send(403, 'Forbidden');
    const action = req.url?.slice(1);
    if (!Object.hasOwn(actions, action)) return send(404, 'Not found');
    try {
      await execute(actions[action]);
      return send(
        200,
        '<p>Действие выполнено.</p><p><a href="/">Назад</a></p>',
      );
    } catch {
      return send(
        500,
        '<p>Действие не выполнено. Сообщите об этом разработчику.</p><p><a href="/">Назад</a></p>',
      );
    }
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const execute = (args) =>
    run(
      'docker',
      [
        'compose',
        '-f',
        'compose.yaml',
        '-f',
        'compose.f03-acceptance.yaml',
        '--project-name',
        'system-integration-f03-acceptance',
        ...args,
      ],
      { cwd: root, timeout: 60000, windowsHide: true },
    );
  createAcceptanceControl('http://127.0.0.1:15175', execute).listen(
    15175,
    '127.0.0.1',
  );
}
