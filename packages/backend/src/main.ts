import './common/controller-overlay-startup';

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { type INestApplication, type LogLevel, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module';
import { AppService } from './app.service';
import { SentinelService } from './modules/system/sentinel.service';
import type { RequestHandler } from 'express';
import { createHash } from 'node:crypto';
import { compressedAssets } from './common/static-assets';
import { APP_DIR, DATA_DIR } from './common/constants';
import { installVerifiedIngress } from './common/verified-ingress';
import { ConfigurationService } from './core/config/configuration.service';
import { TransferIngress } from './modules/host-transfer/transfer-ingress';
import { coreCaptureRecoveryRequired } from './common/backup-maintenance';
import { inspectCoreCaptureSourceHold } from './modules/system-backups/time-machine-core-source-hold';
import { continueCoreCaptureAfterListen } from './modules/system-backups/time-machine-core-bootstrap';
import { generateSystemEnvFile } from './common/helpers/env-helpers';
import { captureInstallationMode, installationMode } from './common/installation-mode';
import { BackupRestoreJournal } from './modules/system-backups/backup-restore-journal';
import { BackupRestoresService } from './modules/system-backups/backup-restores.service';
import { SystemBackupsService } from './modules/system-backups/system-backups.service';
import { SettingsBackupApplyService } from './modules/system-backups/settings-backup-apply.service';
import { TimeMachineCorePreparationService } from './modules/system-backups/time-machine-core-preparation.service';
import { TimeMachineCoreReconciliationService } from './modules/system-backups/time-machine-core-reconciliation.service';
import { prepareSettingsRestoreEnvironment } from './modules/system-backups/settings-restore-startup';
import {
  captureRestoreStartupRole,
  retainedBootstrapStartup,
  retainedSettledStartup,
  waitForRestoreStartup,
} from './modules/system-backups/backup-restore-startup';
import { BackupRestoreActivationService } from './modules/system-backups/backup-restore-activation.service';
import {
  VerifierStartupDiagnostics,
  VerifierStartupFailure,
  reportVerifierStartupFailure,
} from './modules/system-backups/backup-restore-diagnostics';

const verifierDiagnostics = new VerifierStartupDiagnostics();
const installerReadOnlyConfig = process.env.ORBIS_INSTALLER_READ_ONLY_CONFIG === 'true';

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

  // write the swagger.json file to the assets folder
  await fs.promises.writeFile(path.join(APP_DIR, 'packages', 'backend', 'src', 'swagger.json'), JSON.stringify(document, null, 2));
}

async function bootstrap() {
  const captureHold = await inspectCoreCaptureSourceHold(DATA_DIR);
  if (captureHold === 'invalid') console.warn('Core capture source hold requires review.');
  const installation = installationMode();
  // Recovery must be decided before seed, settings or connection files can be generated.
  const restoreMode = coreCaptureRecoveryRequired()
    ? 'ordinary'
    : await waitForRestoreStartup({
        dataDirectory: DATA_DIR,
        controller: os.hostname(),
        installation,
        onHeld: () => console.warn('Waiting for full restore recovery before starting Orbis.'),
      });
  captureRestoreStartupRole(restoreMode);
  if (restoreMode === 'verify' && installation.phase === 'hold') verifierDiagnostics.enable();
  if (restoreMode === 'candidate' && installation.phase === 'normal') {
    const restore =
      (await BackupRestoreJournal.active(path.join(DATA_DIR, 'backups', 'restores'))) ??
      (await BackupRestoreJournal.latest(path.join(DATA_DIR, 'backups', 'restores')));
    if (!restore || restore.state.decision !== 'commit' || !restore.state.candidateController.startsWith(os.hostname()))
      throw new Error('Restore startup ownership changed.');
    captureInstallationMode({ ORBIS_INSTALLER_TRANSACTION: restore.state.id, ORBIS_INSTALLER_PHASE: 'resume' });
  } else captureInstallationMode();
  if (coreCaptureRecoveryRequired()) await generateSystemEnvFile({ readOnly: true });
  else
    await prepareSettingsRestoreEnvironment(DATA_DIR, () =>
      verifierDiagnostics.run('env', () =>
        generateSystemEnvFile({
          readOnly: installerReadOnlyConfig || restoreMode === 'verify' || retainedBootstrapStartup() || retainedSettledStartup(),
        }),
      ),
    );

  const app = await verifierDiagnostics.run('app', () =>
    NestFactory.create<NestExpressApplication>(AppModule, {
      abortOnError: !verifierDiagnostics.active,
      forceCloseConnections: true,
      logger: [process.env.LOG_LEVEL as LogLevel, 'error', 'warn', 'fatal'],
    }),
  );
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  await verifierDiagnostics.run('recovery', async () => {
    await app.get(TimeMachineCorePreparationService).prepareStartup();
    await app.get(TimeMachineCoreReconciliationService).prepareStartup();
  });

  const appService = app.get(AppService);
  await verifierDiagnostics.run('database', () =>
    appService.bootstrap(() =>
      verifierDiagnostics.run('recovery', async () => {
        await app.get(SettingsBackupApplyService).prepareStartup();
        await app.get(SystemBackupsService).onModuleInit();
        await app.get(BackupRestoresService).prepareStartup();
      }),
    ),
  );
  const activation = app.get(BackupRestoreActivationService);
  activation.configureRetainedContinuation({
    prepare: () => appService.prepareRetainedNormalContinuation(),
    activate: () => appService.activateRetainedNormalContinuation(),
  });
  if (!coreCaptureRecoveryRequired()) await verifierDiagnostics.run('activation', () => activation.resumeApps());

  const ingress = app.get(TransferIngress);
  installVerifiedIngress(app, app.get(ConfigurationService).get('traefik').trustedProxyIps, (address) => ingress.addresses(address));
  app.setGlobalPrefix('/api');
  app.useGlobalPipes(new ValidationPipe());
  app.enableCors();
  app.use(cookieParser());
  if (process.env.NODE_ENV === 'production') {
    const sentinel = app.get(SentinelService);
    const consoleRoute: RequestHandler = async (request, response, next) => {
      if (request.path !== '/recovery/' || !['GET', 'HEAD'].includes(request.method)) return next();
      const html = await sentinel.consoleDocument();
      if (!html) return next(); // Older Sentinel releases retain the bundled console.
      const script = html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/)?.[1];
      if (!script) return next();
      const hash = createHash('sha256').update(script).digest('base64');
      response
        .set('Cache-Control', 'no-store')
        .set('X-Orbis-Console', 'sentinel')
        .set(
          'Content-Security-Policy',
          `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
        )
        .type('html')
        .send(html);
    };
    app.use(consoleRoute);
    app.use(compressedAssets(path.join(APP_DIR, 'assets', 'frontend')));
  }

  await setupSwagger(app);

  await verifierDiagnostics.run('listen', () => app.listen(3000));
  appService.refreshCatalogueAfterListen();
  if (captureHold === 'held') {
    const captureStartup = new AbortController();
    const cancelCaptureStartup = () => captureStartup.abort();
    process.once('SIGTERM', cancelCaptureStartup);
    process.once('SIGINT', cancelCaptureStartup);
    try {
      await continueCoreCaptureAfterListen(app, DATA_DIR, captureStartup.signal);
    } catch {
      console.warn('Snapshot recovery needs attention. Orbis remains held.');
    } finally {
      process.removeListener('SIGTERM', cancelCaptureStartup);
      process.removeListener('SIGINT', cancelCaptureStartup);
    }
  }
}

bootstrap().catch((err) => {
  if (verifierDiagnostics.active) {
    reportVerifierStartupFailure(
      err instanceof VerifierStartupFailure ? err : new VerifierStartupFailure('startup', undefined),
      (marker, finished) => process.stderr.write(marker, finished),
      () => process.exit(1),
    );
    return;
  }
  console.error(err);
  process.exit(1);
});
