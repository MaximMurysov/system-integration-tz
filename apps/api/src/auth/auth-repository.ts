import { ServiceUnavailableException } from '@nestjs/common';
import { isTemporaryDatabaseError } from '@system-integration/main-db';
import type { MainDatabase } from '@system-integration/main-db';

const userFields = { id: true, login: true, role: true } as const;

export class AuthRepository {
  constructor(private readonly db: MainDatabase) {}

  private async query<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (isTemporaryDatabaseError(error)) {
        throw new ServiceUnavailableException();
      }
      throw error;
    }
  }

  findCredentials(login: string) {
    return this.query(() =>
      this.db.user.findUnique({
        where: { login },
        select: { ...userFields, passwordHash: true },
      }),
    );
  }

  findSession(tokenHash: string) {
    return this.query(() =>
      this.db.session.findUnique({
        where: { tokenHash },
        select: {
          user: { select: userFields },
          csrfToken: true,
          expiresAt: true,
        },
      }),
    );
  }

  replaceSession(
    session: {
      userId: string;
      tokenHash: string;
      csrfToken: string;
      expiresAt: Date;
    },
    previousTokenHash?: string,
    reentry = false,
  ) {
    return this.query(() =>
      this.db.$transaction(async (tx) => {
        if (previousTokenHash) {
          const where = { tokenHash: previousTokenHash };
          if (reentry) {
            const previous = await tx.session.findUnique({
              where,
              select: { id: true },
            });
            if (previous) return { status: 'conflict' } as const;
          } else {
            const { count } = await tx.session.deleteMany({ where });
            if (count !== 1) return { status: 'conflict' } as const;
          }
        }
        const created = await tx.session.create({
          data: session,
          select: { user: { select: userFields }, csrfToken: true },
        });
        return { status: 'created', session: created } as const;
      }),
    );
  }

  revokeSession(tokenHash: string) {
    return this.query(() =>
      this.db.session.deleteMany({ where: { tokenHash } }),
    );
  }
}
