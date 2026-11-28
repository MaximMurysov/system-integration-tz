import type { ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Role } from '@system-integration/contracts';
import { publicRouteKey } from '@system-integration/service-runtime';
import { authConfigKey, requireTrustedOrigin } from './auth-config';
import type { AuthConfig } from './auth-config';
import { AuthService } from './auth-service';
import {
  attachSession,
  currentSession,
  readSessionCookie,
  tokenPattern,
} from './session-http';
import type { SessionRequest } from './session-http';

const rolesKey = Symbol('roles');
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
export const Roles = (...roles: Role[]) => SetMetadata(rolesKey, roles);
export const CurrentUser = createParamDecorator(
  (_: unknown, context: ExecutionContext) =>
    currentSession(context.switchToHttp().getRequest<SessionRequest>()).user,
);

function isPublic(reflector: Reflector, context: ExecutionContext) {
  return reflector.getAllAndOverride<boolean>(publicRouteKey, [
    context.getHandler(),
    context.getClass(),
  ]);
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    http.getResponse<ServerResponse>().setHeader('Cache-Control', 'no-store');
    if (isPublic(this.reflector, context)) return true;

    const request = http.getRequest<SessionRequest>();
    attachSession(
      request,
      await this.auth.authenticate(readSessionCookie(request)),
    );
    return true;
  }
}

@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(authConfigKey) private readonly config: AuthConfig,
  ) {}

  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<SessionRequest>();
    if (
      isPublic(this.reflector, context) ||
      safeMethods.has(request.method ?? '')
    )
      return true;

    requireTrustedOrigin(this.config, request.headers.origin);
    const candidate = request.headers['x-csrf-token'];
    const expected = currentSession(request).csrfToken;
    if (
      typeof candidate !== 'string' ||
      !tokenPattern.test(candidate) ||
      !tokenPattern.test(expected) ||
      !timingSafeEqual(Buffer.from(candidate), Buffer.from(expected))
    )
      throw new ForbiddenException();

    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext) {
    const roles = this.reflector.getAllAndOverride<Role[]>(rolesKey, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (roles === undefined) return true;

    const { user } = currentSession(
      context.switchToHttp().getRequest<SessionRequest>(),
    );
    if (!roles.includes(user.role)) throw new ForbiddenException();
    return true;
  }
}
