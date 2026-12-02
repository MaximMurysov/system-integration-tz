import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  NotFoundException,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { EmulatorDatabase } from '@system-integration/emulator-db';
import getRawBody from 'raw-body';

const modes = new Set([
  'NORMAL',
  'UNAVAILABLE',
  'DROP_RESPONSE',
  'DUPLICATE_EVENT',
  'DELAYED_EVENT',
  'OUT_OF_ORDER',
  'REJECT_OPERATION',
]);
export class AdminService {
  private readonly enabled: boolean;
  private readonly secret: string;
  private readonly origin: string;
  private readonly trustedIp: string | undefined;
  constructor(
    private readonly db: EmulatorDatabase,
    env: NodeJS.ProcessEnv,
  ) {
    this.enabled = env.EMULATOR_DEMO_ENABLED === 'true';
    this.secret = env.EMULATOR_ADMIN_SECRET ?? '';
    this.origin = env.EMULATOR_ADMIN_ORIGIN ?? '';
    this.trustedIp = env.EMULATOR_ADMIN_TRUSTED_IP;
    if (this.enabled) {
      if (this.secret.length < 32) throw new Error('Invalid admin secret');
      const origin = new URL(this.origin);
      if (
        !['http:', 'https:'].includes(origin.protocol) ||
        origin.origin !== this.origin ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
      )
        throw new Error('Invalid admin origin');
      if (this.trustedIp) {
        const parts = this.trustedIp.split('.').map(Number);
        const privateV4 =
          isIP(this.trustedIp) === 4 &&
          (parts[0] === 10 ||
            (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) ||
            (parts[0] === 192 && parts[1] === 168));
        if (!privateV4) throw new Error('Invalid trusted admin IP');
      }
    }
  }
  check(req: IncomingMessage, requiresSecret: boolean, mutation = false) {
    if (!this.enabled) throw new NotFoundException();
    if (req.headers.host !== new URL(this.origin).host)
      throw new ForbiddenException();
    const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    if (!['127.0.0.1', '::1', this.trustedIp].includes(ip))
      throw new ForbiddenException();
    if (requiresSecret) {
      const hash = (value: string) =>
        createHash('sha256').update(value).digest();
      const supplied = req.headers['x-emulator-secret'];
      if (
        typeof supplied !== 'string' ||
        !timingSafeEqual(hash(supplied), hash(this.secret))
      )
        throw new ForbiddenException();
    }
    if (mutation && req.headers.origin !== this.origin)
      throw new ForbiddenException();
  }
  async state() {
    return this.db.$transaction(
      async (tx) => {
        const [scenarios, operations, executions, events] = await Promise.all([
          tx.faultScenario.findMany({
            orderBy: { createdAt: 'desc' },
            take: 100,
          }),
          tx.externalOperation.findMany({
            orderBy: { createdAt: 'desc' },
            take: 100,
          }),
          tx.executionRecord.findMany({
            orderBy: { executedAt: 'desc' },
            take: 100,
          }),
          tx.externalEvent.findMany({
            orderBy: { occurredAt: 'desc' },
            take: 100,
            include: {
              deliveries: {
                include: { history: { orderBy: { attemptNumber: 'asc' } } },
              },
            },
          }),
        ]);
        const operationExecutions = await tx.executionRecord.findMany({
          where: {
            operationId: {
              in: operations.map((operation) => operation.operationId),
            },
          },
          select: { operationId: true },
        });
        const executed = new Set(
          operationExecutions.map((record) => record.operationId),
        );
        return {
          scenarios,
          operations: operations.map((operation) => ({
            ...operation,
            executionCount: executed.has(operation.operationId) ? 1 : 0,
          })),
          executions,
          events,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
  async setScenario(value: unknown) {
    if (
      typeof value !== 'object' ||
      value === null ||
      !('mode' in value) ||
      !('count' in value) ||
      !('delayMs' in value) ||
      Object.keys(value).length !== 3
    )
      throw new BadRequestException();
    const { mode, count, delayMs } = value;
    if (
      typeof mode !== 'string' ||
      !modes.has(mode) ||
      typeof count !== 'number' ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 100 ||
      typeof delayMs !== 'number' ||
      !Number.isInteger(delayMs) ||
      delayMs < 0 ||
      delayMs > 3600000
    )
      throw new BadRequestException();
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(57898234)`;
      await tx.faultScenario.updateMany({
        where: { remaining: { gt: 0 } },
        data: { remaining: 0 },
      });
      await tx.faultScenario.create({
        data: { id: randomUUID(), mode, remaining: count, params: { delayMs } },
      });
    });
    return { configured: true };
  }
}

@Controller('admin')
export class AdminController {
  constructor(private readonly admin: AdminService) {}
  @Get()
  page(@Req() req: IncomingMessage, @Res() res: ServerResponse) {
    this.admin.check(req, false);
    const nonce = randomBytes(18).toString('base64');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    );
    res.end(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Эмулятор</title>
<style nonce="${nonce}">body{font:16px system-ui;max-width:75rem;margin:auto;padding:1rem}label{display:block;margin:.8rem 0}input,select,button{font:inherit;padding:.4rem}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#eee;padding:1rem}button{margin-right:.5rem}</style><p id="availability" role="status">Проверка доступности...</p>
<main><h1>Эмулятор внешней системы</h1><p>Введите секрет управления, чтобы просмотреть состояние или выбрать сценарий.</p><label>Секрет <input id="secret" type="password" autocomplete="off"></label><label>Сценарий <select id="mode"><option>NORMAL</option><option>UNAVAILABLE</option><option>DROP_RESPONSE</option><option>DUPLICATE_EVENT</option><option>DELAYED_EVENT</option><option>OUT_OF_ORDER</option><option>REJECT_OPERATION</option></select></label><label>Число срабатываний <input id="count" type="number" min="1" max="100" value="1"></label><label>Задержка события, мс <input id="delay" type="number" min="0" max="3600000" value="10000"></label><button id="set">Применить сценарий</button><button id="refresh">Обновить состояние</button><p id="message" role="status"></p><h2>Сценарии, операции, исполнения и события</h2><pre id="state">Нажмите «Обновить состояние».</pre></main>
<script nonce="${nonce}">async function checkAvailability(){const target=document.getElementById('availability');try{const response=await fetch('/health/ready',{signal:AbortSignal.timeout(4000)});const health=await response.json();target.textContent=response.ok&&health.status==='ready'?'Доступен: PostgreSQL подключена':'Недоступен: PostgreSQL не готова'}catch{target.textContent='Недоступен: нет ответа эмулятора'}}document.getElementById('refresh').addEventListener('click',checkAvailability);void checkAvailability();</script>
<script nonce="${nonce}">'use strict';const el=(id)=>document.getElementById(id);async function call(path,options={}){const response=await fetch(path,{...options,headers:{'X-Emulator-Secret':el('secret').value,...options.headers}});if(!response.ok)throw new Error('Запрос отклонён: '+response.status);return response.json()}async function refresh(){try{el('state').textContent=JSON.stringify(await call('/admin/api/state'),null,2);el('message').textContent='Состояние обновлено'}catch(e){el('message').textContent=e.message}}el('refresh').addEventListener('click',refresh);el('set').addEventListener('click',async()=>{try{await call('/admin/api/scenarios',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode:el('mode').value,count:Number(el('count').value),delayMs:Number(el('delay').value)})});await refresh()}catch(e){el('message').textContent=e.message}});</script></html>`);
  }
  @Get('api/state')
  @Header('Cache-Control', 'no-store')
  state(@Req() req: IncomingMessage) {
    this.admin.check(req, true);
    return this.admin.state();
  }
  @Post('api/scenarios')
  @Header('Cache-Control', 'no-store')
  async scenario(@Req() req: IncomingMessage) {
    this.admin.check(req, true, true);
    if (
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
        req.headers['content-type'] ?? '',
      ) ||
      req.headers['content-encoding']
    )
      throw new BadRequestException();
    let value: unknown;
    try {
      value = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(
          await getRawBody(req, {
            limit: 4096,
            length: req.headers['content-length'],
          }),
        ),
      );
    } catch {
      req.resume();
      throw new BadRequestException();
    }
    return this.admin.setScenario(value);
  }
}
