import type { ServerResponse } from 'node:http';
import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { AuthSession } from '@system-integration/contracts';
import { Public } from '@system-integration/service-runtime';
import { authConfigKey, requireTrustedOrigin } from './auth-config';
import type { AuthConfig } from './auth-config';
import { AuthService } from './auth-service';
import { readLoginBody } from './login-body';
import { LoginSource } from './login-source';
import { LoginThrottled } from './login-throttle';
import {
  currentSession,
  readSessionCookie,
  writeSessionCookie,
} from './session-http';
import type { SessionRequest } from './session-http';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly loginSource: LoginSource,
    @Inject(authConfigKey) private readonly config: AuthConfig,
  ) {}

  @Post('login')
  @Public()
  @HttpCode(200)
  async login(
    @Req() request: SessionRequest,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<AuthSession> {
    requireTrustedOrigin(this.config, request.headers.origin);
    const input = await readLoginBody(request);
    try {
      const { token, expiresAt, session } = await this.auth.login(input, {
        previousToken: readSessionCookie(request),
        reentry: request.headers['x-session-reentry'] === 'true',
        source: await this.loginSource.read(request),
      });
      writeSessionCookie(response, this.config.secure, token, expiresAt);
      return session;
    } catch (error) {
      if (error instanceof LoginThrottled) {
        response.setHeader('Retry-After', error.retryAfter);
      }
      throw error;
    }
  }

  @Get('me')
  me(@Req() request: SessionRequest): AuthSession {
    const { user, csrfToken } = currentSession(request);
    return { user, csrfToken };
  }

  @Post('logout')
  @HttpCode(204)
  async logout(
    @Req() request: SessionRequest,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<void> {
    if (await this.auth.logout(currentSession(request))) {
      writeSessionCookie(response, this.config.secure);
    }
  }
}
