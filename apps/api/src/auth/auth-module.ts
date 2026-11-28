import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { MainDatabase } from '@system-integration/main-db';
import { authConfigKey } from './auth-config';
import type { AuthConfig } from './auth-config';
import { AuthController } from './auth-controller';
import { AuthGuard, CsrfGuard, RolesGuard } from './auth-guards';
import { AuthRepository } from './auth-repository';
import { AuthService } from './auth-service';
import { LoginSource } from './login-source';
import { LoginThrottle } from './login-throttle';
import { OwnershipPolicy } from './ownership-policy';

@Module({})
export class AuthModule {
  static register(database: MainDatabase, config: AuthConfig): DynamicModule {
    return {
      module: AuthModule,
      controllers: [AuthController],
      providers: [
        { provide: authConfigKey, useValue: config },
        {
          provide: AuthRepository,
          useFactory: () => new AuthRepository(database),
        },
        AuthService,
        LoginSource,
        LoginThrottle,
        OwnershipPolicy,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: CsrfGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
      exports: [OwnershipPolicy],
    };
  }
}
