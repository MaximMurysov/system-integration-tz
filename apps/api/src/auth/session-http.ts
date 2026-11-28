import type { IncomingMessage, ServerResponse } from 'node:http';
import { UnauthorizedException } from '@nestjs/common';
import type { SessionContext } from './auth-service';

const cookieName = 'si_session';
const verifiedSession = Symbol('verifiedSession');
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export interface SessionRequest extends IncomingMessage {
  [verifiedSession]?: SessionContext;
}

export function readSessionCookie(request: IncomingMessage) {
  const cookies = request.headers.cookie?.split(';') ?? [];
  const matching = cookies
    .map((part) => part.trim())
    .filter((part) => part.startsWith(cookieName + '='));
  const [sessionCookie] = matching;
  if (!sessionCookie || matching.length !== 1) return undefined;
  const token = sessionCookie.slice(cookieName.length + 1);
  return tokenPattern.test(token) ? token : undefined;
}

export function writeSessionCookie(
  response: ServerResponse,
  secure: boolean,
  token = '',
  expiresAt = new Date(0),
) {
  const maxAge = Math.max(
    0,
    Math.floor((expiresAt.getTime() - Date.now()) / 1000),
  );
  const attributes = [
    `${cookieName}=${token}`,
    'Path=/api',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
    `Expires=${expiresAt.toUTCString()}`,
  ];
  if (secure) attributes.push('Secure');
  response.setHeader('Set-Cookie', attributes.join('; '));
}

export function attachSession(
  request: SessionRequest,
  session: SessionContext,
) {
  request[verifiedSession] = session;
}

export function currentSession(request: SessionRequest) {
  const session = request[verifiedSession];
  if (!session) throw new UnauthorizedException();
  return session;
}
