import { createHash, randomBytes } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { LoginInput, AuthSession } from '@system-integration/contracts';
import { verifyPassword } from '@system-integration/main-db';
import { AuthRepository } from './auth-repository';
import { LoginThrottle } from './login-throttle';

const sessionTtlMs = 8 * 60 * 60 * 1000;
const newToken = () => randomBytes(32).toString('base64url');
const hashToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');

export interface SessionContext extends AuthSession {
  tokenHash: string;
}

interface LoginAttempt {
  previousToken?: string;
  reentry: boolean;
  source: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly repo: AuthRepository,
    private readonly throttle: LoginThrottle,
  ) {}

  async login(
    input: LoginInput,
    { previousToken, reentry, source }: LoginAttempt,
  ) {
    const credentials = await this.throttle.run(async () => {
      const candidate = await this.repo.findCredentials(input.login);
      const valid = await verifyPassword(
        input.password,
        candidate?.passwordHash,
      );
      if (!valid || !candidate) throw new UnauthorizedException();
      return candidate;
    }, source);

    const token = newToken();
    const expiresAt = new Date(Date.now() + sessionTtlMs);
    const result = await this.repo.replaceSession(
      {
        userId: credentials.id,
        tokenHash: hashToken(token),
        csrfToken: newToken(),
        expiresAt,
      },
      previousToken ? hashToken(previousToken) : undefined,
      reentry,
    );
    if (result.status === 'conflict') throw new ConflictException();
    return { token, expiresAt, session: result.session };
  }

  async authenticate(token?: string): Promise<SessionContext> {
    if (!token) throw new UnauthorizedException();

    const tokenHash = hashToken(token);
    const session = await this.repo.findSession(tokenHash);
    if (!session || session.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException();
    }
    return { user: session.user, csrfToken: session.csrfToken, tokenHash };
  }

  async logout(session: SessionContext) {
    const { count } = await this.repo.revokeSession(session.tokenHash);
    return count === 1;
  }
}
