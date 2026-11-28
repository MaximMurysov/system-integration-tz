import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

const capacity = 20;
const refillIntervalMs = 3_000;
const maxConcurrent = 2;
const maxSources = 4_096;
const fullRefillMs = capacity * refillIntervalMs;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

function retryAfter(milliseconds: number) {
  return Math.max(1, Math.ceil(milliseconds / 1_000));
}

export class LoginThrottled extends HttpException {
  constructor(readonly retryAfter: number) {
    super('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
  }
}

@Injectable()
export class LoginThrottle {
  private readonly sources = new Map<string, Bucket>();
  private active = 0;

  async run<T>(attempt: () => Promise<T>, source: string): Promise<T> {
    if (this.active >= maxConcurrent) throw new LoginThrottled(1);

    this.useToken(source);
    this.active += 1;
    try {
      return await attempt();
    } finally {
      this.active -= 1;
    }
  }

  private useToken(source: string) {
    const now = performance.now();
    const bucket = this.sources.get(source);
    const tokens = bucket
      ? Math.min(
          capacity,
          bucket.tokens + (now - bucket.updatedAt) / refillIntervalMs,
        )
      : capacity;
    if (tokens < 1) {
      throw new LoginThrottled(retryAfter((1 - tokens) * refillIntervalMs));
    }
    if (!bucket && this.sources.size >= maxSources) {
      const oldest = this.sources.entries().next().value;
      if (oldest) {
        const [key, { updatedAt }] = oldest;
        const wait = updatedAt + fullRefillMs - now;
        if (wait > 0) throw new LoginThrottled(retryAfter(wait));
        this.sources.delete(key);
      }
    }
    // Keep the map ordered by the most recent admitted attempt.
    this.sources.delete(source);
    this.sources.set(source, { tokens: tokens - 1, updatedAt: now });
  }
}
