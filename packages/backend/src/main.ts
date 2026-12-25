import './common/arktype-runtime-config';

import fs from 'node:fs';
import path from 'node:path';
import { type INestApplication, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { refuseOwnQuestions } from './modules/auth/external-forward-auth';
import { stopGit } from './modules/app-stores/native-git';
import { AppEmbeddingService } from './modules/apps/app-embedding.service';
import { AppModule } from './app.module';
import { AppService } from './app.service';
import { ResetService } from './modules/system-reset/reset.service';
import { compressedAssets } from './common/static-assets';
import { APP_DIR, DATA_DIR } from './common/constants';
import { readJson } from './common/large-text';
import { notifyClientStatusChanged } from './common/restoration-status';
import { followUpdate } from './common/update-gate';
import { installVerifiedIngress } from './common/verified-ingress';
import { ConfigurationService } from './core/config/configuration.service';
import { TransferIngress } from './modules/host-transfer/transfer-ingress';
import { generateSystemEnvFile } from './common/helpers/env-helpers';
import { finishSettingsRestore } from './modules/system-backups/settings-restore-startup';

async function setupSwagger(app: INestApplication) {
  if (process.env.NODE_ENV === 'production') {
    return;
  }

  const { DocumentBuilder, SwaggerModule } = await import('@nestjs/swagger');
  const { normalizeOpenApiOperationIds } = await import('./common/openapi-operation-id');
  const config = new DocumentBuilder()
    .setTitle('Orbis API')
    .setDescription('API specification for Orbis')
    .setVersion('1.0')
    .setOpenAPIVersion('3.1.0')
    .build();

  const document = SwaggerModule.createDocument(app, config, {
    operationIdFactory: (_: string, methodKey: string) => methodKey,
  });
  normalizeOpenApiOperationIds(document);
  SwaggerModule.setup('api/docs', app, document);

  await fs.promises.writeFile(path.join(APP_DIR, 'packages', 'backend', 'src', 'swagger.json'), JSON.stringify(document, null, 2));
}

async function bootstrap() {
  await finishSettingsRestore(DATA_DIR);
  await generateSystemEnvFile();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    forceCloseConnections: true,
    logger: [process.env.LOG_LEVEL as LogLevel, 'error', 'warn', 'fatal'],
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, stopGit);
  // As process 1 in its container, Orbis is not ended by its own signal.
  app.enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true });

  const appService = app.get(AppService);
  await appService.bootstrap();

  const { frames } = app.get(AppEmbeddingService);
  app.use(frames.handle.bind(frames));
  app.use(refuseOwnQuestions);
  const ingress = app.get(TransferIngress);
  const configuration = app.get(ConfigurationService);
  installVerifiedIngress(
    app,
    () => configuration.get('traefik').trustedProxyIps,
    (address) => ingress.addresses(address),
  );
  app.setGlobalPrefix('/api');
  app.enableCors();
  app.use(cookieParser());
  if (process.env.NODE_ENV === 'production') {
    app.use(compressedAssets(path.join(APP_DIR, 'assets', 'frontend')));
  }

  readJson(app);
  await setupSwagger(app);

  await followUpdate(notifyClientStatusChanged);
  await app.listen(3000);
  await app.get(ResetService).afterListen();
  appService.refreshCatalogueAfterListen();
}

bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});
