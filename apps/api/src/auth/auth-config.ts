import { ForbiddenException } from '@nestjs/common';

export function readAuthConfig(env: NodeJS.ProcessEnv) {
  const allowHttp = env.AUTH_ALLOW_INSECURE_LOCAL_HTTP === 'true';
  const trustedProxyHost = env.AUTH_TRUSTED_PROXY_HOST || undefined;
  const explicitOrigin = env.AUTH_ORIGIN || undefined;
  const webPort = env.WEB_PORT;
  if (!explicitOrigin && allowHttp && webPort) {
    if (!/^[1-9]\d{0,4}$/.test(webPort) || Number(webPort) > 65535) {
      throw new Error('Invalid WEB_PORT for local auth.');
    }
    return {
      origin: new URL(`http://127.0.0.1:${webPort}`).origin,
      secure: false,
      trustedProxyHost,
    };
  }
  const origin = explicitOrigin;
  if (origin === undefined) return { origin, secure: true, trustedProxyHost };

  const url = URL.parse(origin);
  const localHttp =
    allowHttp &&
    url?.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    !url ||
    url.origin !== origin ||
    (url.protocol !== 'https:' && !localHttp)
  ) {
    throw new Error(
      'Set AUTH_ORIGIN to an exact HTTPS origin. Loopback HTTP requires AUTH_ALLOW_INSECURE_LOCAL_HTTP=true.',
    );
  }

  return { origin, secure: !localHttp, trustedProxyHost };
}

export type AuthConfig = ReturnType<typeof readAuthConfig>;
export const authConfigKey = Symbol('authConfig');

export function requireTrustedOrigin(config: AuthConfig, origin?: string) {
  if (!config.origin || origin !== config.origin)
    throw new ForbiddenException();
}
