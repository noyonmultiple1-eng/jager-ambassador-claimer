import * as http from 'http';
import {
  AMBASSADOR_SESSION_KEY,
  BSC_CHAIN_ID,
  config,
  CONTRACTS,
  validateStartupConfig,
} from './config';
import { logger } from './logger';
import { closeStorage, getStateSnapshot, getStorageBackendLabel, initStorage } from './storage';
import { bawAvailable, restoreAmbassadorSessionOnStartup } from './wallet';
import {
  getClaimerTelemetry,
  haltLoopTimerForShutdown,
  resumeAutoClaimLoopIfEnabled,
} from './claimer';
import { createAmbassadorBot } from './bot';

function startHealthServer(): http.Server {
  const startedAt = Date.now();
  const server = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      const snap = getStateSnapshot();
      const tel = getClaimerTelemetry();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'jager-ambassador-claimer',
          chainId: BSC_CHAIN_ID,
          sessionKey: AMBASSADOR_SESSION_KEY,
          targetReferrer: config.TARGET_REFERRER_AGENT_ID,
          targetAddress: config.TARGET_REFERRER_ADDRESS,
          bawAvailable: bawAvailable(),
          storage: getStorageBackendLabel(),
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          autoClaimEnabled: tel.autoClaimEnabled,
          loopTimerActive: tel.loopTimerActive,
          intervalMinutes: tel.intervalMinutes,
          intervalMs: tel.intervalMs,
          autoTransferEnabled: snap.autoTransferEnabled,
          secondaryWalletAddress: snap.secondaryWalletAddress,
          transferAmountUsdt: snap.transferAmountUsdt,
          tickInProgress: tel.tickInProgress,
          ticksExecuted: tel.ticksExecuted,
          lastTickAt: tel.lastTickAt,
          nextTickAt: tel.nextTickAt,
          lastReportStatus: tel.lastReportStatus,
          lastTickOutcome: tel.lastTickOutcome,
          totalClaimedUsdt: snap.totalClaimedUsdt,
          totalClaimsCount: snap.totalClaimsCount,
          totalTransferredUsdt: snap.totalTransferredUsdt,
          totalTransfersCount: snap.totalTransfersCount,
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  server.listen(config.PORT, '0.0.0.0', () => {
    logger.info({ port: config.PORT }, 'Healthcheck HTTP server listening on /health');
  });

  return server;
}

async function main(): Promise<void> {
  validateStartupConfig();

  logger.info(
    {
      chainId: BSC_CHAIN_ID,
      sessionKey: AMBASSADOR_SESSION_KEY,
      targetReferrer: config.TARGET_REFERRER_AGENT_ID,
      targetAddress: config.TARGET_REFERRER_ADDRESS,
      mintContract: CONTRACTS.MINT_CONTRACT,
      usdtContract: CONTRACTS.USDT,
      jagerPayer: CONTRACTS.JAGER_PAYER,
      defaultIntervalMinutes: config.DEFAULT_CLAIM_INTERVAL_MINUTES,
      adminCount: config.ADMIN_TELEGRAM_IDS.length,
      bawAvailable: bawAvailable(),
    },
    'Starting standalone JAGER Ambassador Claimer + Auto-Transfer Bot',
  );

  // 1. Initialize isolated PostgreSQL + local JSON fallback storage
  await initStorage();

  // 2. Restore persisted `ambassador-main` baw session bundle onto disk if needed
  await restoreAmbassadorSessionOnStartup();

  // 3. Start Railway / healthcheck HTTP server
  const healthServer = startHealthServer();

  // 4. Initialize and launch admin-only Telegram bot
  const bot = createAmbassadorBot();

  await bot.telegram
    .setMyCommands([
      { command: 'start', description: 'Open Ambassador Claimer & Auto-Transfer dashboard' },
      { command: 'connect', description: 'Pair referrer Binance Agentic Wallet (QR)' },
      { command: 'start_loop', description: 'Start auto-claim loop at selected interval' },
      { command: 'stop_loop', description: 'Stop auto-claim loop' },
      { command: 'interval_1', description: 'Set auto-claim interval to 1 minute (60s)' },
      { command: 'interval_5', description: 'Set auto-claim interval to 5 minutes (300s)' },
      { command: 'interval_10', description: 'Set auto-claim interval to 10 minutes (600s)' },
      { command: 'interval_15', description: 'Set auto-claim interval to 15 minutes (900s)' },
      { command: 'set_transfer_wallet', description: 'Set Secondary BEP-20 wallet for auto-transfer' },
      { command: 'set_transfer_amount', description: 'Set USDT amount to auto-transfer after claim' },
      { command: 'toggle_auto_transfer', description: 'Toggle post-claim USDT Auto-Transfer ON/OFF' },
      { command: 'test_transfer', description: 'Run a manual one-off test transfer to Secondary Wallet' },
      { command: 'claim_now', description: 'Check, claim rewards, and auto-transfer immediately' },
      { command: 'status', description: 'View wallet, balances, transfer config, and loop status' },
      { command: 'disconnect', description: 'Disconnect isolated ambassador-main session' },
    ])
    .catch((err) => {
      logger.warn({ err: (err as Error).message }, 'setMyCommands failed (non-fatal)');
    });

  // Launch Telegram polling (non-blocking)
  void bot.launch({ dropPendingUpdates: false }).catch((err) => {
    logger.error({ err: (err as Error).message }, 'Telegram bot launch failed');
    process.exit(1);
  });

  logger.info('Telegram bot launched successfully');

  // 5. Auto-resume claim loop if persisted `autoClaimEnabled === true`
  const resumed = await resumeAutoClaimLoopIfEnabled();
  if (resumed) {
    logger.info(
      { intervalMinutes: getClaimerTelemetry().intervalMinutes },
      'Resumed persisted auto-claim loop automatically on startup',
    );
  }

  // Graceful shutdown
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down JAGER Ambassador Claimer Bot gracefully…');
    haltLoopTimerForShutdown();
    try {
      bot.stop(signal);
    } catch {
      // ignore if not yet running
    }
    await new Promise<void>((resolve) => {
      healthServer.close(() => resolve());
      setTimeout(resolve, 3_000);
    });
    await closeStorage();
    logger.info('Shutdown complete');
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

void main().catch((err) => {
  logger.error({ err: (err as Error)?.message ?? String(err) }, 'Fatal startup error');
  process.exit(1);
});
