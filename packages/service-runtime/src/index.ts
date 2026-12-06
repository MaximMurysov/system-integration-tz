import 'reflect-metadata';
import { ConsoleLogger, Module } from '@nestjs/common';
import type { DynamicModule, INestApplication, Type } from '@nestjs/common';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { HealthController } from './health/health.controller';
import { HealthService } from './health/health.service';
import { MetadataRepository } from './health/metadata.repository';
import type { MetadataDatabase } from './health/metadata.repository';
import { HttpErrorFilter } from './http-error.filter';
import type { DatabaseOwner } from './config';

export { readServiceConfig } from './config';
export { retryDelay } from './retry-delay';
export { Public, publicRouteKey } from './public-route';

@Module({})
export class HealthModule {
  static register(
    createDatabase: () => MetadataDatabase,
    owner: DatabaseOwner,
  ): DynamicModule {
    return {
      module: HealthModule,
      controllers: [HealthController],
      providers: [
        {
          provide: MetadataRepository,
          useFactory: () => new MetadataRepository(createDatabase(), owner),
        },
        {
          provide: HealthService,
          inject: [MetadataRepository],
          useFactory: (repository: MetadataRepository) =>
            new HealthService(repository),
        },
      ],
    };
  }
}

export async function createHttpApplication(
  module: Type | DynamicModule,
  service: string,
  prefix?: string,
): Promise<INestApplication> {
  const app = await NestFactory.create(module, {
    abortOnError: false,
    bodyParser: false,
    forceCloseConnections: service === 'worker',
    logger: new ConsoleLogger({
      json: true,
      context: service,
      logLevels: ['log', 'warn', 'error'],
    }),
  });

  const adapterHost = app.get(HttpAdapterHost);
  adapterHost.httpAdapter.getInstance().disable('x-powered-by');
  app.useGlobalFilters(new HttpErrorFilter(adapterHost));
  if (prefix) app.setGlobalPrefix(prefix);
  return app;
}

export async function serve(
  create: () => Promise<{ app: INestApplication; port: number; host: string }>,
  service: string,
): Promise<void> {
  let app: INestApplication | undefined;
  try {
    const configured = await create();
    app = configured.app;
    app.enableShutdownHooks();
    await app.listen(configured.port, configured.host);
  } catch {
    new ConsoleLogger({ json: true, context: service }).error({
      event: 'bootstrap_failed',
    });
    try {
      await app?.close();
    } catch {
      new ConsoleLogger({ json: true, context: service }).error({
        event: 'shutdown_failed',
      });
    } finally {
      process.exitCode = 1;
    }
  }
}
