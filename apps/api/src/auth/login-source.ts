import { lookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { authConfigKey } from './auth-config';
import type { AuthConfig } from './auth-config';

const gatewayCacheMs = 5_000;

function address(value?: string) {
  if (!value) return undefined;
  if (isIPv4(value)) return value;
  if (!isIPv6(value) || value.includes('%')) return undefined;
  const host = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const [, upper, lower] = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(host) ?? [];
  if (!upper || !lower) return host;
  const high = parseInt(upper, 16);
  const low = parseInt(lower, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

@Injectable()
export class LoginSource {
  private gatewayAddresses?: Promise<(string | undefined)[]>;
  private gatewayExpires = 0;

  constructor(@Inject(authConfigKey) private readonly config: AuthConfig) {}

  async read(request: IncomingMessage) {
    const peer = address(request.socket.remoteAddress);
    const forwarded = request.headers['x-si-client-ip'];
    const source =
      typeof forwarded === 'string' ? address(forwarded) : undefined;
    const gateway = this.config.trustedProxyHost;
    if (source && peer && gateway && (await this.isGateway(gateway, peer))) {
      return source;
    }
    return peer ?? 'unknown';
  }

  private async isGateway(gateway: string, peer: string) {
    const exactAddress = address(gateway);
    if (exactAddress) return peer === exactAddress;

    if (!this.gatewayAddresses || this.gatewayExpires <= performance.now()) {
      this.gatewayExpires = Infinity;
      this.gatewayAddresses = lookup(gateway, { all: true })
        .then((records) => records.map((record) => address(record.address)))
        .catch(() => [])
        .finally(() => {
          this.gatewayExpires = performance.now() + gatewayCacheMs;
        });
    }
    return (await this.gatewayAddresses).includes(peer);
  }
}
