import { createHmac, randomUUID } from 'node:crypto';
import { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { externalEventSchema } from '@system-integration/contracts';
import type { EmulatorDatabase } from '@system-integration/emulator-db';

const eventSecretPattern = /^[\x21-\x7e]{32,}$/;

export class EventDispatcher
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private abort?: AbortController;
  constructor(
    private readonly db: EmulatorDatabase,
    private readonly url: string | undefined,
    private readonly secret?: string,
  ) {
    if (url) {
      const parsed = new URL(url);
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.hash
      )
        throw new Error('Invalid emulator event URL');
    }
    if (secret !== undefined && !eventSecretPattern.test(secret)) {
      throw new Error('Invalid emulator event secret');
    }
  }
  onApplicationBootstrap() {
    if (this.url) this.schedule();
  }
  async onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.abort?.abort();
    await this.active;
  }
  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.active = this.dispatch()
        .catch(() =>
          console.error(JSON.stringify({ event: 'emulator_dispatch_failed' })),
        )
        .finally(() => this.schedule());
    }, 100);
  }
  private async dispatch() {
    const token = randomUUID();
    const claimed = await this.db.$transaction(async (tx) => {
      const exhausted = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM event_deliveries WHERE status='SENDING' AND lease_until < clock_timestamp() AND attempts >= 8
        ORDER BY lease_until, id FOR UPDATE SKIP LOCKED LIMIT 50`;
      for (const row of exhausted) {
        await tx.$executeRaw`UPDATE event_delivery_attempts SET status='LEASE_EXPIRED', finished_at=clock_timestamp() WHERE delivery_id=${row.id}::uuid AND status='IN_PROGRESS'`;
        await tx.$executeRaw`UPDATE event_deliveries SET status='FAILED', lease_token=NULL, lease_until=NULL WHERE id=${row.id}::uuid`;
      }
      const rows = await tx.$queryRaw<
        { id: string; event_id: string; attempts: number }[]
      >`
        UPDATE event_deliveries SET status='SENDING', attempts=attempts+1, lease_token=${token}::uuid, lease_until=clock_timestamp()+interval '5 seconds'
        WHERE id=(SELECT d.id FROM event_deliveries d
          JOIN external_events e ON e.event_id=d.event_id
          JOIN external_operations o ON o.operation_id=e.operation_id
          WHERE ((d.status IN ('PENDING','RETRY_WAIT') AND d.next_attempt_at <= clock_timestamp()) OR (d.status='SENDING' AND d.lease_until < clock_timestamp()))
          AND d.attempts < 8
          AND (o.scenario <> 'OUT_OF_ORDER' OR e.version <> 1 OR EXISTS (
            SELECT 1 FROM external_events newer JOIN event_deliveries delivered ON delivered.event_id=newer.event_id
            WHERE newer.operation_id=e.operation_id AND newer.version=2 AND delivered.status IN ('DELIVERED','FAILED')))
          ORDER BY d.next_attempt_at, d.id FOR UPDATE OF d SKIP LOCKED LIMIT 1)
        RETURNING id, event_id, attempts`;
      const row = rows[0];
      if (!row) return undefined;
      await tx.$executeRaw`UPDATE event_delivery_attempts SET status='LEASE_EXPIRED', finished_at=clock_timestamp() WHERE delivery_id=${row.id}::uuid AND status='IN_PROGRESS'`;
      await tx.eventDeliveryAttempt.create({
        data: {
          id: token,
          deliveryId: row.id,
          attemptNumber: row.attempts,
          status: 'IN_PROGRESS',
        },
      });
      return row;
    });
    if (!claimed) return;
    let httpStatus: number | undefined;
    let invalidEvent = false;
    try {
      const event = await this.db.externalEvent.findUniqueOrThrow({
        where: { eventId: claimed.event_id },
      });
      const parsed = externalEventSchema.safeParse(event.content);
      if (!parsed.success) {
        invalidEvent = true;
        throw new Error('Invalid stored event');
      }
      this.abort = new AbortController();
      const signal = AbortSignal.any([
        this.abort.signal,
        AbortSignal.timeout(1500),
      ]);
      const body = JSON.stringify(parsed.data);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.secret) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = createHmac('sha256', this.secret)
          .update(`${timestamp}.`)
          .update(body, 'utf8')
          .digest('hex');
        headers['X-Event-Timestamp'] = timestamp;
        headers['X-Event-Signature'] = `sha256=${signature}`;
      }
      const response = await fetch(this.url!, {
        method: 'POST',
        headers,
        body,
        signal,
        redirect: 'manual',
      });
      httpStatus = response.status;
      await response.body?.cancel();
    } catch {
      /* A network failure has an unknown delivery outcome. */
    } finally {
      this.abort = undefined;
    }
    const delivered =
      httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300;
    const permanent =
      invalidEvent ||
      (httpStatus !== undefined &&
        httpStatus < 500 &&
        httpStatus !== 408 &&
        httpStatus !== 429);
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM event_deliveries WHERE id=${claimed.id}::uuid FOR UPDATE`;
      const rows = await tx.$queryRaw<{ id: string }[]>`
        UPDATE event_deliveries SET status=${delivered ? 'DELIVERED' : permanent || claimed.attempts >= 8 ? 'FAILED' : 'RETRY_WAIT'},
          next_attempt_at=clock_timestamp() + (least(power(2, attempts), 60) * (0.75 + random() * 0.5) * interval '1 second'), lease_token=NULL, lease_until=NULL
        WHERE id=${claimed.id}::uuid AND lease_token=${token}::uuid AND lease_until > clock_timestamp() RETURNING id`;
      if (rows.length)
        await tx.$executeRaw`UPDATE event_delivery_attempts SET status=${delivered ? 'DELIVERED' : 'ERROR'}, finished_at=clock_timestamp(), http_status=${httpStatus ?? null} WHERE id=${token}::uuid`;
    });
  }
}
