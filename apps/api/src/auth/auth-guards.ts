import type { ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
  ConflictException,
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
const expectedSessionKey = Symbol('expectedSession');
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
export const Roles = (...roles: Role[]) => SetMetadata(rolesKey, roles);
export const RequireExpectedSession = () =>
  SetMetadata(expectedSessionKey, true);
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

function matchesToken(candidate: unknown, expected: string) {
  return (
    typeof candidate === 'string' &&
    tokenPattern.test(candidate) &&
    tokenPattern.test(expected) &&
    timingSafeEqual(Buffer.from(candidate), Buffer.from(expected))
  );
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
    if (isPublic(this.reflector, context)) return true;

    const request = context.switchToHttp().getRequest<SessionRequest>();
    if (safeMethods.has(request.method ?? '')) {
      if (
        this.reflector.get<boolean>(expectedSessionKey, context.getHandler())
      ) {
        const { csrfToken, user } = currentSession(request);
        if (
          request.headers['x-expected-role'] !== user.role ||
          !matchesToken(request.headers['x-expected-session'], csrfToken)
        ) {
          throw new ConflictException();
        }
      }
      return true;
    }

    requireTrustedOrigin(this.config, request.headers.origin);
    if (
      !matchesToken(
        request.headers['x-csrf-token'],
        currentSession(request).csrfToken,
      )
    ) {
      throw new ForbiddenException();
    }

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
