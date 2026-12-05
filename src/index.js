// src/index.js
//
// Main entry point for GemiX. Handles startup (directory creation, optional
// system cleanup), initializes all platforms (WhatsApp dedicated/personal +
// Discord), starts schedulers, internal servers, and the attachment tunnel.

import fs from 'fs';
import { execSync } from 'child_process';
import constants from './config/constants.js';
import { createLogger } from './utils/logger.js';
import envConfig from './config/env.js';
import { initDedicatedWhatsApp } from './platforms/whatsapp/dedicated.js';
import { initPersonalWhatsApp } from './platforms/whatsapp/personal.js';
import { initDiscord } from './platforms/discord/client.js';
import { startScheduler, stopScheduler, setSchedulerWaClient } from './scheduler/engine.js';
import { notifyAdmin, setAdminNotifierClient } from './utils/adminNotifier.js';
import workspaceRuntime from './sandbox/workspaceRuntime.js';
import { startInternalNotifyServer, stopInternalNotifyServer } from './utils/internalNotifyServer.js';
import {
  clearTempStagingOnStartup,
  startTempFileServer,
  stopTempFileServer
} from './utils/tempFileServer.js';
import { resolveProviderProfile } from './ai/providers/providerProfile.js';
import { runProviderPreflight, logFeatureBindings } from './ai/providers/preflight.js';
import { initApiLogRetention } from './ai/apiLogs.js';
import { shutdownWhatsAppClient } from './platforms/whatsapp/client.js';
import { isWaLifecycleRestartError, isWaPairingCodeError } from './utils/waPuppeteer.js';
import { beginTermination } from './utils/processLifecycle.js';
import { settleWithDeadline } from './utils/shutdownDeadline.js';
import { withPromiseTimeout } from './utils/promiseTimeout.js';

const { TASKS_DIR, DATA_DIR } = constants;
const { STARTUP_SYSTEM_CLEANUP } = envConfig;

const log = createLogger('GemiX');
let dedicatedWaClient = null;
let personalWaClient = null;
let discordClient = null;
let shutdownStarted = false;
let shutdownPromise = null;
let personalRecoveryInProgress = false;
let personalRecoveryTimer = null;

function startPersonalWhatsApp() {
  personalWaClient = initPersonalWhatsApp({
    onFatal: (reason, err) => recoverPersonalWhatsApp(reason, err)
  });
}

async function recoverPersonalWhatsApp(reason, err) {
  if (shutdownStarted || personalRecoveryInProgress) return;
  personalRecoveryInProgress = true;
  const detail = err ? `: ${err?.message || err}` : '';
  log.error(`Personal WhatsApp unavailable (${reason})${detail}; restarting only that client.`);

  const failedClient = personalWaClient;
  personalWaClient = null;
  try {
    await shutdownWhatsAppClient(failedClient);
  } catch (shutdownErr) {
    log.warn(`Personal WhatsApp cleanup failed: ${shutdownErr?.message || shutdownErr}`);
  }

  if (shutdownStarted) {
    personalRecoveryInProgress = false;
    return;
  }
  personalRecoveryTimer = setTimeout(() => {
    personalRecoveryTimer = null;
    personalRecoveryInProgress = false;
    if (!shutdownStarted) startPersonalWhatsApp();
  }, 15_000);
}

/**
 * Create the data directories GemiX needs and, if opted in, run the Linux
 * host cleanup (crash dumps, dangling Docker images, caches). Runs before
 * anything else so later steps never race a missing directory.
 */
function runStartupCleanup() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(TASKS_DIR)) fs.mkdirSync(TASKS_DIR, { recursive: true });
  clearTempStagingOnStartup();

  // System cleanup on startup (opt-in via STARTUP_SYSTEM_CLEANUP).
  // See env.js for flag behavior and .env.example for deployment options.
  if (STARTUP_SYSTEM_CLEANUP && process.platform === 'linux') {
    try {
      log.info('Running system cleanup on startup (STARTUP_SYSTEM_CLEANUP=true)...');

      // 1. Crash dumps (Chromium/Puppeteer)
      const apportSize = execSync('du -sh /var/lib/apport 2>/dev/null || echo "0"', { encoding: 'utf-8' }).trim();
      const crashSize = execSync('du -sh /var/crash 2>/dev/null || echo "0"', { encoding: 'utf-8' }).trim();
      log.info(`   Crash dumps: apport=${apportSize.split('\t')[0]}, crash=${crashSize.split('\t')[0]}`);

      execSync('sudo rm -rf /var/lib/apport/* 2>/dev/null || true', { encoding: 'utf-8' });
      execSync('sudo rm -rf /var/crash/* 2>/dev/null || true', { encoding: 'utf-8' });

      // 2. Docker cleanup. Container pruning is label-scoped so a GemiX
      // restart cannot delete stopped containers belonging to another app.
      try {
        execSync(
          'sudo docker container prune -f --filter label=gemix.kind=workspace-runtime 2>/dev/null || true',
          { encoding: 'utf-8' }
        );
        execSync('sudo docker image prune -f 2>/dev/null || true', { encoding: 'utf-8' });
        log.info('   Docker cleaned (stopped GemiX workspace containers, dangling images)');
      } catch (err) {
        log.debug(`   Docker cleanup skipped: ${err.message}`);
      }

      // 3. User cache directories. ~/.cache/puppeteer holds the browser
      //    WhatsApp Web runs in (see platforms/whatsapp/client.js), so it is
      //    the one entry this must not remove.
      try {
        const homeCacheSize = execSync('du -sh ~/.cache 2>/dev/null || echo "0"', { encoding: 'utf-8' }).trim();
        log.info(`   ~/.cache: ${homeCacheSize.split('\t')[0]}`);
        execSync(
          'find ~/.cache -mindepth 1 -maxdepth 1 ! -name puppeteer -exec rm -rf {} + 2>/dev/null || true',
          { encoding: 'utf-8' }
        );

        const pipCacheSize = execSync('pip cache info 2>/dev/null | grep "Total" || echo "0"', { encoding: 'utf-8' }).trim();
        log.info(`   pip cache: ${pipCacheSize}`);
        execSync('pip cache purge 2>/dev/null || true', { encoding: 'utf-8' });
      } catch (err) {
        log.debug(`   Cache cleanup skipped: ${err.message}`);
      }

      log.info('System cleanup completed');
    } catch (err) {
      log.warn(`System cleanup failed: ${err.message}`);
    }
  } else {
    log.debug('System cleanup skipped (set STARTUP_SYSTEM_CLEANUP=true to enable)');
  }
}

log.info('GemiX - Avvio in corso...\n');

runStartupCleanup();

// Preflight: the runtime contract is checked hard (a profile that cannot drive
// the main brain is a configuration error that will never fix itself), the
// credential softly (it may well be there by the first message).
(async () => {
  const profile = resolveProviderProfile();
  await runProviderPreflight(profile);
  logFeatureBindings(profile);

  dedicatedWaClient = initDedicatedWhatsApp({
    onFatal: (reason, err) => fatalExit(`WA dedicated ${reason}`, err)
  });

  dedicatedWaClient.on('ready', () => {
    setSchedulerWaClient(dedicatedWaClient);
    setAdminNotifierClient(dedicatedWaClient);
  });

  startPersonalWhatsApp();

  discordClient = await initDiscord();

  workspaceRuntime.init();
  initApiLogRetention();
  startScheduler();
  startInternalNotifyServer();
  await startTempFileServer();
})().catch((err) => {
  log.error('Startup failed:', err);
  void fatalExit('startup failure', err);
});

async function shutdownHandler(signal, exitCode = 0, fatalError = null) {
  if (shutdownPromise) return shutdownPromise;
  shutdownStarted = true;
  beginTermination();
  if (personalRecoveryTimer) {
    clearTimeout(personalRecoveryTimer);
    personalRecoveryTimer = null;
  }
  shutdownPromise = (async () => {
    log.info(`\nGemiX - Shutting down (${signal})...`);
    if (fatalError) {
      try {
        await withPromiseTimeout(
          notifyAdmin('Fatal Process Error', formatProcessErrorForAdmin(fatalError)),
          3_000,
          'fatal admin notification'
        );
      } catch (err) {
        log.warn(`Fatal admin notification failed: ${err.message}`);
      }
    }

    stopScheduler();
    const cleanup = await settleWithDeadline([
      () => shutdownWhatsAppClient(dedicatedWaClient),
      () => shutdownWhatsAppClient(personalWaClient),
      () => discordClient?.destroy(),
      () => stopInternalNotifyServer(),
      () => stopTempFileServer(),
      () => workspaceRuntime.shutdownAll()
    ], 15_000);
    if (cleanup.timedOut) {
      log.error(`Shutdown deadline exceeded during ${signal}; forcing process exit.`);
    } else {
      for (const result of cleanup.results) {
        if (result.status === 'rejected') {
          log.warn(`Cleanup failed during ${signal}: ${result.reason?.message || result.reason}`);
        }
      }
    }
    process.exit(exitCode);
  })();
  return shutdownPromise;
}

function fatalExit(reason, err) {
  return shutdownHandler(reason, 1, err);
}

process.once('SIGINT', () => { void shutdownHandler('SIGINT'); });
process.once('SIGTERM', () => { void shutdownHandler('SIGTERM'); });

/**
 * Format process-level errors for admin WhatsApp. Full stacks are useful in
 * PM2 logs; WA/Puppeteer noise (e.g. re-inject page bindings) is summarized.
 * @param {unknown} err
 * @returns {string}
 */
function formatProcessErrorForAdmin(err) {
  const msg = err?.message || String(err);
  const stack = err?.stack || '';
  const blob = `${msg}\n${stack}`;
  if (
    /whatsapp-web\.js|onQRChangedEvent|Failed to add page binding|exposeFunctionIfAbsent|Puppeteer\.js/i
      .test(blob)
  ) {
    return 'Errore con WhatsApp.js (dettagli in console).';
  }
  return `Error: ${msg}\nStack: ${stack}`;
}

process.on('unhandledRejection', (err) => {
  log.error('❌ Unhandled rejection:', err);
  if (isWaLifecycleRestartError(err)) {
    log.warn('Expected WhatsApp lifecycle rejection: restart is already being handled; admin alert suppressed.');
    return;
  }
  if (isWaPairingCodeError(err)) {
    log.warn('WhatsApp pairing-code rejection: WhatsApp client stays unlinked, Discord keeps running.');
    return;
  }
  void fatalExit('unhandledRejection', err);
});

process.once('uncaughtException', (err) => {
  log.error('❌ Uncaught exception:', err);
  void fatalExit('uncaughtException', err);
});
