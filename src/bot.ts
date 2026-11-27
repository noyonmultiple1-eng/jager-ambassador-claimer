import { Markup, Telegraf, type Context } from 'telegraf';
import {
  AMBASSADOR_SESSION_KEY,
  config,
  CONTRACTS,
  isAdminTelegramId,
  type ClaimIntervalMinutes,
} from './config';
import { logger } from './logger';
import {
  disconnectReferrerWallet,
  ensureAmbassadorSessionActive,
  startReferrerPairing,
  waitForReferrerPairingVerification,
  type AmbassadorWalletHealth,
} from './wallet';
import { readMintContractStatus, readWalletBalances } from './bsc';
import { fetchAmbassadorRewardsStatus } from './jager';
import { generateQrPngBuffer } from './qr';
import {
  getClaimerTelemetry,
  runManualTestTransfer,
  runSingleClaimCycle,
  setClaimerNotifier,
  startAutoClaimLoop,
  stopAutoClaimLoop,
  updateClaimIntervalMinutes,
  type ClaimRunResult,
} from './claimer';
import type { AutoTransferResult } from './transfer';
import {
  getAutoTransferSettings,
  getClaimIntervalMinutes,
  getStateSnapshot,
  getStorageBackendLabel,
  isAutoClaimEnabled,
  setAutoTransferEnabled,
  setSecondaryWalletAddress,
  setTransferAmountUsdt,
} from './storage';

type PendingInputMode = 'TRANSFER_WALLET' | 'TRANSFER_AMOUNT';
const pendingAdminInputs = new Map<number, { mode: PendingInputMode; expiresAt: number }>();
const PENDING_INPUT_TTL_MS = 5 * 60_000;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function intervalLabel(minutes: ClaimIntervalMinutes): string {
  return `${minutes}m (${minutes * 60}s)`;
}

function formatTxLink(txHash: string | null | undefined): string {
  if (!txHash) return 'None yet';
  return `<a href="https://bscscan.com/tx/${txHash}">${txHash.slice(0, 14)}…${txHash.slice(-8)}</a>`;
}

function extractCommandArg(ctx: Context): string {
  const msg = ctx.message;
  if (!msg || !('text' in msg) || typeof msg.text !== 'string') return '';
  const parts = msg.text.trim().split(/\s+/);
  return parts.length > 1 ? parts.slice(1).join(' ').trim() : '';
}

function buildMainKeyboard() {
  const active = getClaimIntervalMinutes();
  const transfer = getAutoTransferSettings();
  const ivLabel = (m: ClaimIntervalMinutes) =>
    active === m ? `⏱️ ${m} Min ✅` : `⏱️ ${m} Min`;

  return Markup.inlineKeyboard([
    [Markup.button.callback('🔗 Connect Referrer Wallet', 'connect_wallet')],
    [
      Markup.button.callback('▶️ Start Auto-Claim', 'start_loop'),
      Markup.button.callback('⏹️ Stop Auto-Claim', 'stop_loop'),
    ],
    [
      Markup.button.callback(ivLabel(1), 'interval_1'),
      Markup.button.callback(ivLabel(5), 'interval_5'),
      Markup.button.callback(ivLabel(10), 'interval_10'),
      Markup.button.callback(ivLabel(15), 'interval_15'),
    ],
    [
      Markup.button.callback('💼 Set Transfer Wallet', 'prompt_transfer_wallet'),
      Markup.button.callback('💵 Set Transfer Amount', 'prompt_transfer_amount'),
    ],
    [
      Markup.button.callback(
        transfer.autoTransferEnabled ? '🔁 Auto-Transfer: ON ✅' : '🔁 Auto-Transfer: OFF',
        'toggle_auto_transfer',
      ),
      Markup.button.callback('🚀 Test Transfer', 'test_transfer'),
    ],
    [
      Markup.button.callback('⚡ Claim Now', 'claim_now'),
      Markup.button.callback('📊 Status', 'status'),
    ],
  ]);
}

function formatWalletIdentityWarning(health: AmbassadorWalletHealth): string {
  if (!health.walletAddress || health.addressMatchesTarget) return '';
  return [
    ``,
    `⚠️ <b>WARNING: DIFFERENT WALLET ADDRESS PAIRED!</b>`,
    `• Expected Referrer: <code>${escapeHtml(config.TARGET_REFERRER_ADDRESS)}</code> (${escapeHtml(config.TARGET_REFERRER_AGENT_ID)})`,
    `• Currently Paired: <code>${escapeHtml(health.walletAddress)}</code>${health.agentId ? ` (${escapeHtml(health.agentId)})` : ''}`,
    `Use /disconnect then /connect to pair your main referrer wallet.`,
  ].join('\n');
}

function formatAutoTransferBlock(tr: AutoTransferResult): string[] {
  const lines: string[] = [``, `💸 <b>Auto-Transfer to Secondary Wallet (BEP-20 USDT)</b>`];

  if (tr.status === 'TRANSFERRED') {
    lines.push(
      `• <b>Transfer Status:</b> ✅ <code>TRANSFERRED</code>${tr.verifiedOnChain ? ' (Confirmed on BSC)' : ' (Broadcasted)'}`,
      `• <b>Secondary Wallet:</b> <code>${escapeHtml(tr.toWallet ?? 'N/A')}</code>`,
      `• <b>Sent USDT Amount:</b> <b>$${escapeHtml(tr.amountUsdt)} USDT</b> (LOW/MED gas)`,
      `• <b>Transfer TX Hash:</b> ${formatTxLink(tr.txHash)}`,
      `• <b>Total Auto-Transferred:</b> $${escapeHtml(tr.totalTransferredUsdt ?? '0.0000')} USDT (${tr.totalTransfersCount ?? 0} transfer${(tr.totalTransfersCount ?? 0) === 1 ? '' : 's'})`,
    );
  } else if (tr.status === 'SKIPPED') {
    lines.push(
      `• <b>Transfer Status:</b> ⏭️ <code>SKIPPED</code> (<code>${escapeHtml(tr.code)}</code>)`,
      `• <b>Secondary Wallet:</b> <code>${escapeHtml(tr.toWallet ?? 'Not set')}</code>`,
      `• <b>Configured Amount:</b> $${escapeHtml(tr.amountUsdt)} USDT`,
      `• <b>Reason:</b> ${escapeHtml(tr.message)}`,
    );
  } else {
    lines.push(
      `• <b>Transfer Status:</b> 🚨 <code>FAILED</code> (<code>${escapeHtml(tr.code)}</code>)`,
      `• <b>Secondary Wallet:</b> <code>${escapeHtml(tr.toWallet ?? 'Not set')}</code>`,
      `• <b>Attempted Amount:</b> $${escapeHtml(tr.amountUsdt)} USDT`,
      `• <b>Error:</b> ${escapeHtml(tr.message)}`,
    );
    if (tr.txHash) {
      lines.push(`• <b>Transfer TX Hash:</b> ${formatTxLink(tr.txHash)}`);
    }
  }

  return lines;
}

/**
 * Formats the detailed per-request Telegram report sent on every scheduled loop tick
 * and every manual ⚡ Claim Now request (`CLAIMED` / `NO_REWARD_OR_NO_FUND` / `ERROR`),
 * including the post-claim Auto-Transfer outcome when a claim succeeds.
 */
export function formatPerRequestReport(result: ClaimRunResult): string {
  const headerBadge =
    result.reportStatus === 'CLAIMED'
      ? '✅ <b>CLAIM REPORT: CLAIMED</b>'
      : result.reportStatus === 'NO_REWARD_OR_NO_FUND'
        ? 'ℹ️ <b>CLAIM REPORT: NO_REWARD_OR_NO_FUND</b>'
        : '🚨 <b>CLAIM REPORT: ERROR</b>';

  const triggerText =
    result.trigger === 'loop'
      ? `⏱️ Scheduled Auto-Claim (Tick #${result.tickNumber})`
      : `⚡ Manual Claim Now (Check #${result.tickNumber})`;

  const lines: string[] = [
    headerBadge,
    ``,
    `• <b>Status:</b> <code>${escapeHtml(result.reportStatus)}</code> (${escapeHtml(result.outcome)})`,
    `• <b>Trigger:</b> ${triggerText}`,
    `• <b>Current Interval:</b> <b>${result.intervalMinutes}m</b> (${result.intervalMinutes * 60}s) | Loop: ${isAutoClaimEnabled() ? '🟢 ON' : '🔴 OFF'}`,
  ];

  if (result.reportStatus === 'CLAIMED') {
    lines.push(
      `• <b>Amount Claimed:</b> <b>+$${escapeHtml(result.claimedUsdt ?? '0.0000')} USDT</b>`,
      `• <b>Claim Mode:</b> ${result.claimMode === 'ONCHAIN_BAW' ? 'BAW On-Chain TX (LOW/MED gas)' : 'jager.live Direct Payout API'}`,
      `• <b>On-Chain Verification:</b> ${result.verifiedOnChain ? '✅ Confirmed on BSC Mainnet (56)' : '⏳ Broadcasted (confirmation pending)'}`,
    );
    if (result.txHash) {
      lines.push(`• <b>Claim TX Hash:</b> ${formatTxLink(result.txHash)}`);
    }
    lines.push(
      `• <b>Bot Total Claimed:</b> <b>$${escapeHtml(result.totalClaimedUsdt)} USDT</b> (${result.totalClaimsCount} claim${result.totalClaimsCount === 1 ? '' : 's'})`,
    );

    if (result.autoTransfer) {
      lines.push(...formatAutoTransferBlock(result.autoTransfer));
    }
  } else if (result.reportStatus === 'NO_REWARD_OR_NO_FUND') {
    lines.push(
      `• <b>Amount Claimed:</b> <b>$0.0000 USDT</b>`,
      `• <b>Pending on jager.live:</b> $${result.pendingUsdt.toFixed(4)} USDT`,
      `• <b>Reason:</b> ${escapeHtml(result.message)}`,
    );
    if (result.payerUsdtBalance != null) {
      lines.push(`• <b>jager.live Payer Fund:</b> $${escapeHtml(result.payerUsdtBalance)} USDT`);
    }
  } else {
    lines.push(
      `• <b>Amount Claimed:</b> <b>$0.0000 USDT</b>`,
      `• <b>Error Code:</b> <code>${escapeHtml(result.errorCode ?? result.outcome)}</code>`,
      `• <b>Error Detail:</b> ${escapeHtml(result.message)}`,
    );
    if (result.txHash) {
      lines.push(`• <b>Claim TX Hash:</b> ${formatTxLink(result.txHash)}`);
    }
  }

  lines.push(
    ``,
    `👤 <b>Updated Wallet & Balances (BSC Mainnet — 56)</b>`,
    `• <b>.ai Agent ID:</b> <code>${escapeHtml(result.agentId ?? 'Not detected')}</code>`,
    `• <b>Wallet:</b> <code>${escapeHtml(result.walletAddress)}</code> (${result.walletConnected ? '🟢 Connected' : '🔴 Disconnected'})`,
    `• <b>USDT Balance:</b> <b>${result.balances ? `$${escapeHtml(result.balances.usdtFormatted)} USDT` : 'RPC unavailable'}</b>`,
    `• <b>BNB Gas Balance:</b> <b>${result.balances ? `${escapeHtml(result.balances.bnbFormatted)} BNB` : 'RPC unavailable'}</b>`,
    `• <b>Lifetime Paid (jager.live):</b> $${result.paidByJagerUsdt.toFixed(4)} USDT`,
  );

  if (result.walletConnected && !result.addressMatchesTarget) {
    lines.push(
      ``,
      `⚠️ <b>WARNING:</b> Connected address differs from target referrer <code>${escapeHtml(config.TARGET_REFERRER_ADDRESS)}</code> (${escapeHtml(config.TARGET_REFERRER_AGENT_ID)}).`,
    );
  }

  return lines.join('\n');
}

export function formatManualTransferReport(tr: AutoTransferResult): string {
  const badge =
    tr.status === 'TRANSFERRED'
      ? '✅ <b>MANUAL TEST TRANSFER: TRANSFERRED</b>'
      : tr.status === 'SKIPPED'
        ? '⏭️ <b>MANUAL TEST TRANSFER: SKIPPED</b>'
        : '🚨 <b>MANUAL TEST TRANSFER: FAILED</b>';

  const lines = [
    badge,
    ...formatAutoTransferBlock(tr),
    ``,
    `👤 <b>Source Wallet & Updated Balances</b>`,
    `• <b>From Wallet:</b> <code>${escapeHtml(tr.fromWallet ?? 'Not connected')}</code>`,
    `• <b>USDT Balance:</b> <b>${tr.postBalances ? `$${escapeHtml(tr.postBalances.usdtFormatted)} USDT` : 'RPC unavailable'}</b>`,
    `• <b>BNB Gas Balance:</b> <b>${tr.postBalances ? `${escapeHtml(tr.postBalances.bnbFormatted)} BNB` : 'RPC unavailable'}</b>`,
  ];

  return lines.join('\n');
}

async function broadcastHtmlToAdmins(
  bot: Telegraf,
  html: string,
  excludeAdminId?: number,
): Promise<void> {
  for (const adminId of config.ADMIN_TELEGRAM_IDS) {
    if (excludeAdminId != null && adminId === excludeAdminId) continue;
    try {
      await bot.telegram.sendMessage(adminId, html, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...buildMainKeyboard(),
      });
    } catch (err) {
      logger.warn(
        { adminId, err: (err as Error).message },
        'Failed to deliver Telegram message to admin',
      );
    }
  }
}

async function safeAnswerCb(ctx: Context, text?: string): Promise<void> {
  if (ctx.callbackQuery) {
    try {
      await ctx.answerCbQuery(text);
    } catch {
      // ignore stale callback query errors
    }
  }
}

export function createAmbassadorBot(): Telegraf {
  const bot = new Telegraf(config.TELEGRAM_BOT_TOKEN);

  // Strict Admin-Only Gate (ADMIN_TELEGRAM_IDS)
  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (!isAdminTelegramId(userId)) {
      logger.warn({ userId, username: ctx.from?.username }, 'Blocked unauthorized Telegram user');
      await safeAnswerCb(ctx, '⛔ Unauthorized admin-only bot.');
      try {
        await ctx.reply('⛔ Access denied. This bot is strictly restricted to configured admin IDs.');
      } catch {
        // ignore reply failure
      }
      return;
    }
    return next();
  });

  // Deliver detailed per-request report on every scheduled tick
  setClaimerNotifier({
    async onRequestReport(result) {
      await broadcastHtmlToAdmins(bot, formatPerRequestReport(result));
    },
  });

  // ── /start ──────────────────────────────────────────────────────────────────
  async function handleStart(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx);
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
    const snap = getStateSnapshot();
    const lines = [
      `🤖 <b>JAGER Ambassador & Referral Auto-Claimer</b>`,
      `<i>Standalone BSC Mainnet (chainId: 56) Claim + Auto-Transfer Bot</i>`,
      ``,
      `🎯 <b>Target Referrer:</b> <code>${escapeHtml(config.TARGET_REFERRER_AGENT_ID)}</code>`,
      `💳 <b>Target Address:</b> <code>${escapeHtml(config.TARGET_REFERRER_ADDRESS)}</code>`,
      `🔒 <b>Isolated BAW Session:</b> <code>${AMBASSADOR_SESSION_KEY}</code>`,
      `🔄 <b>Auto-Claim Loop:</b> ${snap.autoClaimEnabled ? '🟢 ENABLED' : '🔴 STOPPED'}`,
      `⏱️ <b>Selected Interval:</b> <b>${intervalLabel(snap.claimIntervalMinutes)}</b>`,
      ``,
      `💸 <b>Post-Claim Auto-Transfer (BEP-20 USDT)</b>`,
      `• <b>Status:</b> ${snap.autoTransferEnabled ? '🟢 ON' : '🔴 OFF'}`,
      `• <b>Secondary Wallet:</b> <code>${escapeHtml(snap.secondaryWalletAddress ?? 'Not configured')}</code>`,
      `• <b>Transfer Amount:</b> <b>$${escapeHtml(snap.transferAmountUsdt)} USDT</b> per claim`,
      ``,
      `📈 <b>Totals:</b> Claimed <b>$${escapeHtml(snap.totalClaimedUsdt)} USDT</b> (${snap.totalClaimsCount}) | Transferred <b>$${escapeHtml(snap.totalTransferredUsdt)} USDT</b> (${snap.totalTransfersCount})`,
      `🔐 <i>MPC keyless signing via @binance/agentic-wallet (LOW/MEDIUM gas only). Never asks for seed phrases or private keys.</i>`,
    ];

    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...buildMainKeyboard(),
    });
  }

  // ── /connect ────────────────────────────────────────────────────────────────
  async function handleConnect(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx, 'Starting Binance Agentic Wallet pairing…');
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
    const chatId = ctx.chat?.id;
    if (!chatId) return;

    await ctx.reply(
      `🔗 Initializing isolated Binance Agentic Wallet pairing (<code>${AMBASSADOR_SESSION_KEY}</code>)…`,
      { parse_mode: 'HTML' },
    );

    const pairing = await startReferrerPairing();
    if (!pairing) {
      await ctx.reply(
        `❌ Failed to start Binance Agentic Wallet pairing.\nCheck server logs and ensure <code>@binance/agentic-wallet</code> is healthy.`,
        { parse_mode: 'HTML', ...buildMainKeyboard() },
      );
      return;
    }

    if (pairing.alreadyConnected && pairing.walletAddress) {
      const health = await ensureAmbassadorSessionActive();
      const warning = formatWalletIdentityWarning(health);
      const msg = [
        `✅ <b>Referrer Wallet Already Connected!</b>`,
        `• <b>Address:</b> <code>${escapeHtml(pairing.walletAddress)}</code>`,
        `• <b>Agent ID:</b> <code>${escapeHtml(health.agentId ?? 'Not detected')}</code>`,
        `• <b>Target Match:</b> ${health.addressMatchesTarget ? '✅ Matches target referrer' : '⚠️ MISMATCH'}`,
        warning,
      ]
        .filter(Boolean)
        .join('\n');

      await ctx.reply(msg, { parse_mode: 'HTML', ...buildMainKeyboard() });
      return;
    }

    const expiryMin = Math.max(1, Math.round((pairing.expireAt - Date.now()) / 60_000));
    const caption = [
      `🔗 <b>Pair Referrer Binance Agentic Wallet</b>`,
      ``,
      `Target: <b>${escapeHtml(config.TARGET_REFERRER_AGENT_ID)}</b>`,
      `<code>${escapeHtml(config.TARGET_REFERRER_ADDRESS)}</code>`,
      ``,
      `1. Scan this QR in your Binance App (or open the link below).`,
      `2. Approve pairing for your main referrer wallet.`,
      ...(pairing.pairingCode ? [`3. Pairing Code: <code>${escapeHtml(pairing.pairingCode)}</code>`] : []),
      ``,
      `🌐 <a href="${escapeHtml(pairing.urlForWeb)}">Open Binance Pairing Link</a>`,
      `⏳ Expires in ~${expiryMin} min. Waiting automatically for confirmation…`,
    ].join('\n');

    try {
      const qrBuf = await generateQrPngBuffer(pairing.urlForWeb);
      await ctx.replyWithPhoto(
        { source: qrBuf, filename: 'ambassador-wallet-pairing-qr.png' },
        { caption, parse_mode: 'HTML' },
      );
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'QR PNG failed — sending pairing link text');
      await ctx.reply(caption, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
    }

    waitForReferrerPairingVerification(
      pairing.qrCodeId,
      async (health) => {
        const balances = health.walletAddress
          ? await readWalletBalances(health.walletAddress).catch(() => null)
          : null;
        const warning = formatWalletIdentityWarning(health);

        const successHtml = [
          `✅ <b>Referrer Wallet Connected & Session Persisted!</b>`,
          ``,
          `• <b>Paired Address:</b> <code>${escapeHtml(health.walletAddress ?? 'unknown')}</code>`,
          `• <b>Agent ID:</b> <code>${escapeHtml(health.agentId ?? 'Not detected')}</code>`,
          `• <b>Target Match:</b> ${health.addressMatchesTarget ? '✅ Exact match for noyonislam.ai' : '⚠️ DIFFERENT ADDRESS PAIRED'}`,
          `• <b>Developer Mode:</b> ${
            health.devModeEnabled === true
              ? health.devModeExpired
                ? '⚠️ Expired'
                : '✅ Enabled'
              : health.devModeEnabled === false
                ? '⚠️ Disabled'
                : 'ℹ️ Unknown'
          }`,
          ...(balances
            ? [
                `• <b>USDT Balance:</b> $${balances.usdtFormatted} USDT`,
                `• <b>BNB Balance:</b> ${balances.bnbFormatted} BNB`,
              ]
            : []),
          `• <b>Session Persistence:</b> Saved to ${escapeHtml(getStorageBackendLabel())}`,
          warning,
        ]
          .filter(Boolean)
          .join('\n');

        await bot.telegram
          .sendMessage(chatId, successHtml, {
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            ...buildMainKeyboard(),
          })
          .catch(() => {});
      },
      async (reason) => {
        await bot.telegram
          .sendMessage(
            chatId,
            `❌ <b>Wallet Pairing Incomplete</b>\n${escapeHtml(reason)}`,
            { parse_mode: 'HTML', ...buildMainKeyboard() },
          )
          .catch(() => {});
      },
    );
  }

  // ── /disconnect ─────────────────────────────────────────────────────────────
  async function handleDisconnect(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx, 'Disconnecting wallet session…');
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
    await disconnectReferrerWallet();
    await ctx.reply(
      `🔌 Disconnected isolated <code>${AMBASSADOR_SESSION_KEY}</code> session and cleared persisted bundle.\nUse /connect to pair your referrer wallet again.`,
      { parse_mode: 'HTML', ...buildMainKeyboard() },
    );
  }

  // ── /set_transfer_wallet ────────────────────────────────────────────────────
  async function applySecondaryWalletInput(ctx: Context, rawInput: string): Promise<void> {
    const trimmed = rawInput.trim();
    if (/^(clear|none|remove|reset)$/i.test(trimmed)) {
      await setSecondaryWalletAddress(null);
      await ctx.reply(
        `🗑️ <b>Secondary Wallet Cleared.</b>\nAuto-Transfer will be safely skipped until a new BEP-20 address is set.`,
        { parse_mode: 'HTML', ...buildMainKeyboard() },
      );
      return;
    }

    const res = await setSecondaryWalletAddress(trimmed);
    if (!res.ok) {
      await ctx.reply(`❌ <b>Invalid Wallet Address</b>\n${escapeHtml(res.error)}`, {
        parse_mode: 'HTML',
        ...buildMainKeyboard(),
      });
      return;
    }

    const settings = getAutoTransferSettings();
    const lines = [
      `💼 <b>Secondary Transfer Wallet Saved!</b>`,
      ``,
      `• <b>Secondary Wallet (BEP-20):</b> <code>${escapeHtml(res.address ?? '')}</code>`,
      `• <b>Transfer Amount:</b> <b>$${escapeHtml(settings.transferAmountUsdt)} USDT</b>`,
      `• <b>Auto-Transfer:</b> ${settings.autoTransferEnabled ? '🟢 ON' : '🔴 OFF (use /toggle_auto_transfer to enable)'}`,
      `• <b>Persisted:</b> ✅ Saved to ${escapeHtml(getStorageBackendLabel())}`,
    ];
    if (res.address?.toLowerCase() === config.TARGET_REFERRER_ADDRESS.toLowerCase()) {
      lines.push(
        ``,
        `⚠️ <b>Note:</b> This address matches your primary referrer wallet; self-transfers are safely skipped.`,
      );
    }

    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      ...buildMainKeyboard(),
    });
  }

  async function handleSetTransferWalletCommand(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx);
    const arg = extractCommandArg(ctx);
    if (arg) {
      if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
      await applySecondaryWalletInput(ctx, arg);
      return;
    }

    if (ctx.from?.id) {
      pendingAdminInputs.set(ctx.from.id, {
        mode: 'TRANSFER_WALLET',
        expiresAt: Date.now() + PENDING_INPUT_TTL_MS,
      });
    }
    const current = getAutoTransferSettings().secondaryWalletAddress;
    await ctx.reply(
      [
        `💼 <b>Set Secondary Wallet Address (BEP-20 / BSC)</b>`,
        `• <b>Current:</b> <code>${escapeHtml(current ?? 'Not set')}</code>`,
        ``,
        `Reply now with the <code>0x...</code> wallet address to receive automatic BEP-20 USDT transfers after each successful claim (or reply <code>clear</code> to remove).`,
        `<i>You can also run: <code>/set_transfer_wallet 0xYourSecondaryWallet</code></i>`,
      ].join('\n'),
      { parse_mode: 'HTML' },
    );
  }

  // ── /set_transfer_amount ────────────────────────────────────────────────────
  async function applyTransferAmountInput(ctx: Context, rawInput: string): Promise<void> {
    const res = await setTransferAmountUsdt(rawInput);
    if (!res.ok) {
      await ctx.reply(`❌ <b>Invalid Transfer Amount</b>\n${escapeHtml(res.error)}`, {
        parse_mode: 'HTML',
        ...buildMainKeyboard(),
      });
      return;
    }

    const settings = getAutoTransferSettings();
    const lines = [
      `💵 <b>Auto-Transfer Amount Saved!</b>`,
      ``,
      `• <b>Transfer Amount:</b> <b>$${escapeHtml(res.amount)} USDT</b> (sent after each successful claim)`,
      `• <b>Secondary Wallet:</b> <code>${escapeHtml(settings.secondaryWalletAddress ?? 'Not set yet')}</code>`,
      `• <b>Auto-Transfer:</b> ${settings.autoTransferEnabled ? '🟢 ON' : '🔴 OFF (use /toggle_auto_transfer to enable)'}`,
      `• <b>Persisted:</b> ✅ Saved to ${escapeHtml(getStorageBackendLabel())}`,
    ];
    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      ...buildMainKeyboard(),
    });
  }

  async function handleSetTransferAmountCommand(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx);
    const arg = extractCommandArg(ctx);
    if (arg) {
      if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
      await applyTransferAmountInput(ctx, arg);
      return;
    }

    if (ctx.from?.id) {
      pendingAdminInputs.set(ctx.from.id, {
        mode: 'TRANSFER_AMOUNT',
        expiresAt: Date.now() + PENDING_INPUT_TTL_MS,
      });
    }
    const current = getAutoTransferSettings().transferAmountUsdt;
    await ctx.reply(
      [
        `💵 <b>Set Auto-Transfer Amount (USDT)</b>`,
        `• <b>Current:</b> <b>$${escapeHtml(current)} USDT</b>`,
        ``,
        `Reply now with the exact USDT amount to transfer automatically after each successful claim (e.g., <code>2</code>, <code>4</code>, or <code>2.5</code>).`,
        `<i>You can also run: <code>/set_transfer_amount 4</code></i>`,
      ].join('\n'),
      { parse_mode: 'HTML' },
    );
  }

  // ── /toggle_auto_transfer ───────────────────────────────────────────────────
  async function handleToggleAutoTransfer(ctx: Context): Promise<void> {
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
    const current = getAutoTransferSettings();
    const nextEnabled = !current.autoTransferEnabled;
    await setAutoTransferEnabled(nextEnabled);
    await safeAnswerCb(ctx, `Auto-Transfer ${nextEnabled ? 'ON' : 'OFF'}`);

    const warnings: string[] = [];
    if (nextEnabled) {
      if (!current.secondaryWalletAddress) {
        warnings.push('⚠️ No Secondary Wallet is set yet — tap <b>💼 Set Transfer Wallet</b>.');
      }
      if (Number(current.transferAmountUsdt) <= 0) {
        warnings.push('⚠️ Transfer Amount is $0.0000 — tap <b>💵 Set Transfer Amount</b>.');
      }
    }

    const lines = [
      `🔁 <b>Post-Claim Auto-Transfer: ${nextEnabled ? '🟢 ENABLED (ON)' : '🔴 DISABLED (OFF)'}</b>`,
      ``,
      `• <b>Secondary Wallet:</b> <code>${escapeHtml(current.secondaryWalletAddress ?? 'Not configured')}</code>`,
      `• <b>Transfer Amount:</b> <b>$${escapeHtml(current.transferAmountUsdt)} USDT</b>`,
      `• <b>Gas Policy:</b> LOW / MEDIUM gas only (BSC Mainnet BEP-20 USDT)`,
      `• <b>Persisted:</b> ✅ Saved to ${escapeHtml(getStorageBackendLabel())}`,
      ...(warnings.length > 0 ? [``, ...warnings] : []),
    ];

    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      ...buildMainKeyboard(),
    });
  }

  // ── /test_transfer ──────────────────────────────────────────────────────────
  async function handleTestTransfer(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx, 'Running manual test transfer…');
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);

    const waitMsg = await ctx.reply(
      `🚀 Running one-off BEP-20 USDT transfer to Secondary Wallet via Binance Agentic Wallet (LOW/MEDIUM gas)…`,
      { parse_mode: 'HTML' },
    );

    const res = await runManualTestTransfer();
    const reportHtml = formatManualTransferReport(res);

    await broadcastHtmlToAdmins(bot, reportHtml, ctx.from?.id);

    try {
      await ctx.telegram.editMessageText(
        waitMsg.chat.id,
        waitMsg.message_id,
        undefined,
        reportHtml,
        {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          ...buildMainKeyboard(),
        },
      );
    } catch {
      await ctx.reply(reportHtml, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...buildMainKeyboard(),
      });
    }
  }

  // ── /interval_1 | /interval_5 | /interval_10 | /interval_15 ─────────────────
  async function handleSetInterval(ctx: Context, minutes: ClaimIntervalMinutes): Promise<void> {
    await safeAnswerCb(ctx, `Interval set to ${minutes} min`);
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
    const updated = await updateClaimIntervalMinutes(minutes);

    const lines = [
      `⏱️ <b>Auto-Claim Interval Updated to ${updated.intervalMinutes} Minute${updated.intervalMinutes === 1 ? '' : 's'}!</b>`,
      ``,
      `• <b>Active Interval:</b> <b>${intervalLabel(updated.intervalMinutes)}</b>`,
      `• <b>Persisted:</b> ✅ Saved across restarts & redeploys (${escapeHtml(getStorageBackendLabel())})`,
      `• <b>Loop State:</b> ${updated.loopActive ? '🟢 RUNNING (timer rescheduled immediately)' : '🔴 STOPPED (tap ▶️ Start Auto-Claim to begin)'}`,
      ...(updated.nextTickAt
        ? [`• <b>Next Scheduled Check:</b> <code>${escapeHtml(updated.nextTickAt)}</code>`]
        : []),
    ];

    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      ...buildMainKeyboard(),
    });
  }

  // ── /start_loop ─────────────────────────────────────────────────────────────
  async function handleStartLoop(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx, 'Starting auto-claim loop…');
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
    const health = await ensureAmbassadorSessionActive();
    const minutes = getClaimIntervalMinutes();
    const transfer = getAutoTransferSettings();

    await startAutoClaimLoop(true);

    const lines = [
      `▶️ <b>Auto-Claim Loop STARTED!</b>`,
      ``,
      `• <b>Selected Interval:</b> <b>${intervalLabel(minutes)}</b> (mutex-protected)`,
      `• <b>Post-Claim Auto-Transfer:</b> ${
        transfer.autoTransferEnabled
          ? `🟢 ON ($${escapeHtml(transfer.transferAmountUsdt)} USDT → <code>${escapeHtml(transfer.secondaryWalletAddress ?? 'Not set')}</code>)`
          : '🔴 OFF'
      }`,
      `• <b>Persisted:</b> ✅ Interval, loop state & transfer config survive restarts / redeploys`,
      `• <b>Per-Request Reports:</b> Every scheduled check sends a full report (<code>CLAIMED</code> / <code>NO_REWARD_OR_NO_FUND</code> / <code>ERROR</code>).`,
    ];

    if (!health.connected) {
      lines.push(
        ``,
        `⚠️ <b>Note:</b> Referrer wallet is not currently connected. Tap <b>🔗 Connect Referrer Wallet</b> (/connect) so claims can run.`,
      );
    } else if (!health.addressMatchesTarget) {
      lines.push(formatWalletIdentityWarning(health));
    } else {
      lines.push(
        `• <b>Active Wallet:</b> <code>${escapeHtml(health.walletAddress ?? '')}</code> (${escapeHtml(health.agentId ?? config.TARGET_REFERRER_AGENT_ID)})`,
      );
    }

    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      ...buildMainKeyboard(),
    });
  }

  // ── /stop_loop ──────────────────────────────────────────────────────────────
  async function handleStopLoop(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx, 'Stopping auto-claim loop…');
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
    await stopAutoClaimLoop();
    const minutes = getClaimIntervalMinutes();
    await ctx.reply(
      `⏹️ <b>Auto-Claim Loop STOPPED.</b>\nState persisted (<code>autoClaimEnabled = false</code>, saved interval: <b>${minutes}m</b>). You can still run manual /claim_now anytime.`,
      { parse_mode: 'HTML', ...buildMainKeyboard() },
    );
  }

  // ── /claim_now ──────────────────────────────────────────────────────────────
  async function handleClaimNow(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx, 'Running immediate ambassador reward check…');
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
    const waitMsg = await ctx.reply(
      `⚡ Checking <code>${escapeHtml(config.JAGER_API_BASE_URL)}</code> for claimable ambassador/referral rewards…`,
      { parse_mode: 'HTML' },
    );

    const result = await runSingleClaimCycle('manual');
    const reportHtml = formatPerRequestReport(result);

    // Notify any other configured admin IDs (without double-sending to the invoker)
    await broadcastHtmlToAdmins(bot, reportHtml, ctx.from?.id);

    try {
      await ctx.telegram.editMessageText(
        waitMsg.chat.id,
        waitMsg.message_id,
        undefined,
        reportHtml,
        {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          ...buildMainKeyboard(),
        },
      );
    } catch {
      await ctx.reply(reportHtml, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...buildMainKeyboard(),
      });
    }
  }

  // ── /status ─────────────────────────────────────────────────────────────────
  async function handleStatus(ctx: Context): Promise<void> {
    await safeAnswerCb(ctx, 'Fetching live status…');
    if (ctx.from?.id) pendingAdminInputs.delete(ctx.from.id);
    const [health, mintStatus] = await Promise.all([
      ensureAmbassadorSessionActive(),
      readMintContractStatus(),
    ]);

    const activeAddress = health.walletAddress ?? config.TARGET_REFERRER_ADDRESS;
    const [balances, rewards] = await Promise.all([
      readWalletBalances(activeAddress).catch(() => null),
      fetchAmbassadorRewardsStatus(activeAddress),
    ]);

    const payerBalances = await readWalletBalances(rewards.payerAddress).catch(() => null);
    const snap = getStateSnapshot();
    const tel = getClaimerTelemetry();
    const warning = formatWalletIdentityWarning(health);

    const lines = [
      `📊 <b>JAGER Ambassador Claimer — Live Status</b>`,
      ``,
      `── <b>Wallet & Session (${AMBASSADOR_SESSION_KEY})</b> ──`,
      `• <b>BAW Session:</b> ${health.connected ? '🟢 Connected & Active' : health.sessionExpired ? '🔴 SESSION_EXPIRED' : '🔴 Disconnected'}`,
      `• <b>Paired Address:</b> <code>${escapeHtml(health.walletAddress ?? 'Not paired')}</code>`,
      `• <b>Agent ID:</b> <code>${escapeHtml(health.agentId ?? rewards.agentIdFromApi ?? 'Not detected')}</code>`,
      `• <b>Target Referrer:</b> <code>${escapeHtml(config.TARGET_REFERRER_AGENT_ID)}</code> (${health.addressMatchesTarget ? '✅ Matched' : '⚠️ Not Matched'})`,
      `• <b>Developer Mode:</b> ${
        health.devModeEnabled === true
          ? health.devModeExpired
            ? '⚠️ Expired'
            : '✅ ON'
          : health.devModeEnabled === false
            ? '⚠️ OFF'
            : 'ℹ️ N/A'
      }`,
      ``,
      `── <b>BSC Mainnet Balances (chainId 56)</b> ──`,
      `• <b>USDT:</b> <b>${balances ? `$${balances.usdtFormatted} USDT` : 'RPC unavailable'}</b>`,
      `• <b>BNB (Gas):</b> <b>${balances ? `${balances.bnbFormatted} BNB` : 'RPC unavailable'}</b>`,
      `• <b>JAGER Mint Contract:</b> ${
        mintStatus.available
          ? `${mintStatus.paused ? '⏸️ Paused' : mintStatus.opened ? '🟢 Open' : '🔴 Closed'} (minted: ${mintStatus.totalMinted?.toString() ?? '?'})`
          : 'ℹ️ Read skipped'
      }`,
      `• <b>Refs:</b> Mint <code>${CONTRACTS.MINT_CONTRACT.slice(0, 10)}…</code> | USDT <code>${CONTRACTS.USDT.slice(0, 10)}…</code>`,
      ``,
      `── <b>jager.live Ambassador Rewards</b> ──`,
      `• <b>Pending Claimable:</b> <b>${rewards.ok ? `$${rewards.pendingUsdt.toFixed(4)} USDT` : `API error (${escapeHtml(rewards.error ?? 'unknown')})`}</b>`,
      `• <b>Lifetime Paid (jager.live):</b> $${rewards.paidUsdt.toFixed(4)} USDT`,
      `• <b>Payer Wallet Fund:</b> ${payerBalances ? `$${payerBalances.usdtFormatted} USDT` : 'RPC unavailable'} (<code>${rewards.payerAddress.slice(0, 10)}…</code>)`,
      ...(rewards.ambassadorMeta?.isSuperAmbassador
        ? [
            `• <b>Super Ambassador:</b> Card #${rewards.ambassadorMeta.cardNumber ?? '?'} | Qualified: ${rewards.ambassadorMeta.qualifiedCount ?? '?'} | Round USDT: $${rewards.ambassadorMeta.roundUsdt ?? 0}`,
          ]
        : []),
      `• <b>Rewards Paused:</b> ${rewards.rewardsPaused ? `⚠️ Yes${rewards.payoutsPausedReason ? ` (${escapeHtml(rewards.payoutsPausedReason)})` : ''}` : '✅ No'}`,
      ``,
      `── <b>Post-Claim Auto-Transfer (BEP-20 USDT)</b> ──`,
      `• <b>Auto-Transfer:</b> ${snap.autoTransferEnabled ? '🟢 ON' : '🔴 OFF'}`,
      `• <b>Secondary Wallet:</b> <code>${escapeHtml(snap.secondaryWalletAddress ?? 'Not configured')}</code>`,
      `• <b>Transfer Amount:</b> <b>$${escapeHtml(snap.transferAmountUsdt)} USDT</b> per claim`,
      `• <b>Total Transferred:</b> <b>$${escapeHtml(snap.totalTransferredUsdt)} USDT</b> (${snap.totalTransfersCount} transfers)`,
      `• <b>Last Transfer TX:</b> ${formatTxLink(snap.lastTransferTxHash)}`,
      ``,
      `── <b>Auto-Claim Scheduler</b> ──`,
      `• <b>Auto-Claim:</b> ${isAutoClaimEnabled() ? '🟢 ENABLED' : '🔴 STOPPED'}`,
      `• <b>Interval:</b> <b>${intervalLabel(tel.intervalMinutes)}</b>`,
      `• <b>Mutex Lock:</b> ${tel.tickInProgress ? '🔒 Running check/transfer now' : '🔓 Idle'}`,
      `• <b>Checks Executed:</b> ${tel.ticksExecuted}`,
      `• <b>Last Check:</b> ${tel.lastTickAt ? `${escapeHtml(tel.lastReportStatus)} (${escapeHtml(tel.lastTickOutcome)}) @ ${escapeHtml(tel.lastTickAt)}` : 'None yet'}`,
      ...(tel.nextTickAt
        ? [`• <b>Next Scheduled Check:</b> <code>${escapeHtml(tel.nextTickAt)}</code>`]
        : []),
      `• <b>Bot Total Claimed:</b> <b>$${escapeHtml(snap.totalClaimedUsdt)} USDT</b> (${snap.totalClaimsCount} claims)`,
      `• <b>Last Claim TX:</b> ${formatTxLink(snap.lastClaimTxHash)}`,
      `• <b>Storage:</b> ${escapeHtml(getStorageBackendLabel())}`,
      warning,
    ].filter(Boolean);

    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...buildMainKeyboard(),
    });
  }

  // Register commands
  bot.start(handleStart);
  bot.command('connect', handleConnect);
  bot.command('disconnect', handleDisconnect);
  bot.command('start_loop', handleStartLoop);
  bot.command('stop_loop', handleStopLoop);
  bot.command('interval_1', (ctx) => handleSetInterval(ctx, 1));
  bot.command('interval_5', (ctx) => handleSetInterval(ctx, 5));
  bot.command('interval_10', (ctx) => handleSetInterval(ctx, 10));
  bot.command('interval_15', (ctx) => handleSetInterval(ctx, 15));
  bot.command('set_transfer_wallet', handleSetTransferWalletCommand);
  bot.command('set_transfer_amount', handleSetTransferAmountCommand);
  bot.command('toggle_auto_transfer', handleToggleAutoTransfer);
  bot.command('test_transfer', handleTestTransfer);
  bot.command('claim_now', handleClaimNow);
  bot.command('status', handleStatus);

  // Register inline button callbacks
  bot.action('connect_wallet', handleConnect);
  bot.action('start_loop', handleStartLoop);
  bot.action('stop_loop', handleStopLoop);
  bot.action('interval_1', (ctx) => handleSetInterval(ctx, 1));
  bot.action('interval_5', (ctx) => handleSetInterval(ctx, 5));
  bot.action('interval_10', (ctx) => handleSetInterval(ctx, 10));
  bot.action('interval_15', (ctx) => handleSetInterval(ctx, 15));
  bot.action('prompt_transfer_wallet', handleSetTransferWalletCommand);
  bot.action('prompt_transfer_amount', handleSetTransferAmountCommand);
  bot.action('toggle_auto_transfer', handleToggleAutoTransfer);
  bot.action('test_transfer', handleTestTransfer);
  bot.action('claim_now', handleClaimNow);
  bot.action('status', handleStatus);

  // Interactive reply handler for Secondary Wallet & Transfer Amount prompts
  bot.on('text', async (ctx) => {
    const userId = ctx.from?.id;
    if (!userId) return;
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) {
      pendingAdminInputs.delete(userId);
      return;
    }

    const pending = pendingAdminInputs.get(userId);
    if (!pending) return;

    if (Date.now() > pending.expiresAt) {
      pendingAdminInputs.delete(userId);
      return;
    }

    pendingAdminInputs.delete(userId);
    if (pending.mode === 'TRANSFER_WALLET') {
      await applySecondaryWalletInput(ctx, text);
    } else if (pending.mode === 'TRANSFER_AMOUNT') {
      await applyTransferAmountInput(ctx, text);
    }
  });

  bot.catch((err, ctx) => {
    logger.error(
      { err: (err as Error)?.message ?? String(err), updateType: ctx.updateType },
      'Unhandled Telegraf error',
    );
  });

  return bot;
}
