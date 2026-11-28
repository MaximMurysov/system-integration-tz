import { Injectable, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '@system-integration/contracts';

@Injectable()
export class OwnershipPolicy {
  scope(user: AuthUser): { ownerId?: string } {
    return user.role === 'OPERATOR' ? {} : { ownerId: user.id };
  }

  requireVisible<T extends { ownerId: string }>(
    user: AuthUser,
    resource: T | null | undefined,
  ): T {
    const { ownerId } = this.scope(user);
    if (!resource || (ownerId !== undefined && resource.ownerId !== ownerId)) {
      throw new NotFoundException();
    }
    return resource;
  }
}
