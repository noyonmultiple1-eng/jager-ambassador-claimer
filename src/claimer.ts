import { formatEther, formatUnits, type Address, type Hex } from 'viem';
import { config, type ClaimIntervalMinutes } from './config';
import { logger } from './logger';
import {
  readUsdtBalanceWei,
  readUsdtDecimals,
  readWalletBalances,
  simulateAndEstimateLowMediumGas,
  verifyRewardTxAndUsdtArrival,
  type WalletBalances,
} from './bsc';
import {
  ensureAmbassadorSessionActive,
  executeOnChainClaimViaBaw,
  type BawError,
} from './wallet';
import {
  fetchAmbassadorRewardsStatus,
  requestAmbassadorRewardClaim,
  type AmbassadorProfileMeta,
  type UnsignedClaimTx,
} from './jager';
import {
  executeUsdtTransferToSecondaryWallet,
  type AutoTransferResult,
} from './transfer';
import {
  getClaimIntervalMinutes,
  getStateSnapshot,
  isAutoClaimEnabled,
  recordClaimSuccess,
  setAutoClaimEnabled,
  setClaimIntervalMinutes,
} from './storage';

export type ClaimTrigger = 'loop' | 'manual';

export type ClaimReportStatus = 'CLAIMED' | 'NO_REWARD_OR_NO_FUND' | 'ERROR';

export interface ClaimRunResult {
  reportStatus: ClaimReportStatus;
  outcome:
    | 'CLAIMED'
    | 'NO_REWARD'
    | 'NO_FUND'
    | 'PAUSED'
    | 'BUSY'
    | 'SESSION_EXPIRED'
    | 'INSUFFICIENT_BNB_GAS'
    | 'DEV_MODE_OFF'
    | 'API_ERROR'
    | 'RATE_LIMITED'
    | 'TX_REVERTED'
    | 'ERROR';
  trigger: ClaimTrigger;
  tickNumber: number;
  checkedAt: string;
  intervalMinutes: ClaimIntervalMinutes;
  walletAddress: Address;
  walletConnected: boolean;
  agentId: string | null;
  addressMatchesTarget: boolean;
  claimMode?: 'API' | 'ONCHAIN_BAW';
  claimedUsdt?: string;
  txHash?: Hex;
  verifiedOnChain?: boolean;
  pendingUsdt: number;
  paidByJagerUsdt: number;
  payerUsdtBalance?: string | null;
  ambassadorMeta?: AmbassadorProfileMeta | null;
  balances: WalletBalances | null;
  autoTransfer?: AutoTransferResult;
  totalClaimedUsdt: string;
  totalClaimsCount: number;
  errorCode?: string;
  message: string;
}

export interface ClaimerTelemetry {
  autoClaimEnabled: boolean;
  loopTimerActive: boolean;
  tickInProgress: boolean;
  intervalMinutes: ClaimIntervalMinutes;
  intervalMs: number;
  ticksExecuted: number;
  lastTickAt: string | null;
  nextTickAt: string | null;
  lastTickOutcome: string;
  lastReportStatus: ClaimReportStatus | 'IDLE';
  lastPendingUsdt: number;
  lastPaidByJagerUsdt: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
}

export interface ClaimerNotifier {
  onRequestReport(result: ClaimRunResult): Promise<void>;
}

let notifier: ClaimerNotifier | null = null;
let claimMutexActive = false;
let loopTimer: ReturnType<typeof setTimeout> | null = null;
let loopActive = false;
let ticksExecuted = 0;
let lastTickAt: string | null = null;
let nextTickAt: string | null = null;
let lastTickOutcome = 'IDLE';
let lastReportStatus: ClaimReportStatus | 'IDLE' = 'IDLE';
let lastPendingUsdt = 0;
let lastPaidByJagerUsdt = 0;
let lastErrorCode: string | null = null;
let lastErrorMessage: string | null = null;

export function setClaimerNotifier(cb: ClaimerNotifier): void {
  notifier = cb;
}

export function getActiveIntervalMs(): number {
  return getClaimIntervalMinutes() * 60_000;
}

export function getClaimerTelemetry(): ClaimerTelemetry {
  const intervalMinutes = getClaimIntervalMinutes();
  return {
    autoClaimEnabled: isAutoClaimEnabled(),
    loopTimerActive: loopActive,
    tickInProgress: claimMutexActive,
    intervalMinutes,
    intervalMs: intervalMinutes * 60_000,
    ticksExecuted,
    lastTickAt,
    nextTickAt,
    lastTickOutcome,
    lastReportStatus,
    lastPendingUsdt,
    lastPaidByJagerUsdt,
    lastErrorCode,
    lastErrorMessage,
  };
}

async function readPayerUsdtFormatted(
  payerAddress: Address,
): Promise<{ formatted: string; numeric: number } | null> {
  try {
    const [wei, decimals] = await Promise.all([
      readUsdtBalanceWei(payerAddress),
      readUsdtDecimals(),
    ]);
    const numeric = Number(formatUnits(wei, decimals));
    if (!Number.isFinite(numeric)) return null;
    return { formatted: numeric.toFixed(4), numeric };
  } catch {
    return null;
  }
}

async function deliverLoopReport(result: ClaimRunResult): Promise<void> {
  lastReportStatus = result.reportStatus;
  if (result.reportStatus === 'ERROR') {
    lastErrorCode = result.errorCode ?? result.outcome;
    lastErrorMessage = result.message;
  } else {
    lastErrorCode = null;
    lastErrorMessage = null;
  }

  if (result.trigger === 'loop' && notifier) {
    await notifier.onRequestReport(result).catch((err) => {
      logger.warn({ err: (err as Error).message }, 'Failed delivering scheduled tick Telegram report');
    });
  }
}

/**
 * Executes a single mutex-guarded manual test transfer of configured BEP-20 USDT
 * to the configured Secondary Wallet (shares mutex with the auto-claim loop to prevent nonce races).
 */
export async function runManualTestTransfer(): Promise<AutoTransferResult> {
  const snap = getStateSnapshot();
  if (claimMutexActive) {
    return {
      status: 'FAILED',
      triggerMode: 'MANUAL_TEST',
      code: 'MUTEX_LOCKED',
      fromWallet: null,
      toWallet: snap.secondaryWalletAddress,
      amountUsdt: snap.transferAmountUsdt,
      verifiedOnChain: false,
      postBalances: null,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message: 'Another claim or transfer is currently running (mutex lock active). Retry in a few seconds.',
    };
  }

  claimMutexActive = true;
  try {
    return await executeUsdtTransferToSecondaryWallet({ triggerMode: 'MANUAL_TEST' });
  } finally {
    claimMutexActive = false;
  }
}

/**
 * Executes a single mutex-guarded Ambassador / Referral reward check + claim cycle,
 * followed immediately by Auto-Transfer to the configured Secondary Wallet if enabled.
 */
export async function runSingleClaimCycle(trigger: ClaimTrigger): Promise<ClaimRunResult> {
  const intervalMinutes = getClaimIntervalMinutes();
  const snap = getStateSnapshot();

  if (claimMutexActive) {
    logger.info({ trigger }, 'Claim cycle skipped — previous run still in progress (mutex active)');
    const fallbackAddress = config.TARGET_REFERRER_ADDRESS;
    return {
      reportStatus: 'ERROR',
      outcome: 'BUSY',
      trigger,
      tickNumber: ticksExecuted,
      checkedAt: new Date().toISOString(),
      intervalMinutes,
      walletAddress: fallbackAddress,
      walletConnected: Boolean(snap.pairedWalletAddress),
      agentId: snap.pairedAgentId,
      addressMatchesTarget:
        snap.pairedWalletAddress?.toLowerCase() === config.TARGET_REFERRER_ADDRESS.toLowerCase(),
      pendingUsdt: lastPendingUsdt,
      paidByJagerUsdt: lastPaidByJagerUsdt,
      balances: null,
      totalClaimedUsdt: snap.totalClaimedUsdt,
      totalClaimsCount: snap.totalClaimsCount,
      errorCode: 'MUTEX_LOCKED',
      message: 'Previous claim/transfer request is still running (in-memory mutex lock active). Skipped overlapping run.',
    };
  }

  claimMutexActive = true;
  ticksExecuted += 1;
  const currentTick = ticksExecuted;
  const checkedAt = new Date().toISOString();
  lastTickAt = checkedAt;

  try {
    // 1. Ensure `ambassador-main` baw session is active/restored
    const health = await ensureAmbassadorSessionActive();
    const effectiveAddress = health.walletAddress ?? config.TARGET_REFERRER_ADDRESS;
    const liveBalances = await readWalletBalances(effectiveAddress).catch(() => null);

    if (!health.connected || !health.walletAddress) {
      const code = health.sessionExpired ? 'SESSION_EXPIRED' : 'WALLET_DISCONNECTED';
      const reason =
        health.error ??
        'SESSION_EXPIRED: Ambassador Binance Agentic Wallet is not connected. Run /connect.';
      lastTickOutcome = code;

      const res: ClaimRunResult = {
        reportStatus: 'ERROR',
        outcome: health.sessionExpired ? 'SESSION_EXPIRED' : 'ERROR',
        trigger,
        tickNumber: currentTick,
        checkedAt,
        intervalMinutes,
        walletAddress: effectiveAddress,
        walletConnected: false,
        agentId: health.agentId,
        addressMatchesTarget: health.addressMatchesTarget,
        pendingUsdt: lastPendingUsdt,
        paidByJagerUsdt: lastPaidByJagerUsdt,
        balances: liveBalances,
        totalClaimedUsdt: snap.totalClaimedUsdt,
        totalClaimsCount: snap.totalClaimsCount,
        errorCode: code,
        message: reason,
      };
      await deliverLoopReport(res);
      return res;
    }

    const walletAddress = health.walletAddress;

    // 2. Fetch fresh claimable Ambassador / Referral rewards from https://jager.live
    const rewardStatus = await fetchAmbassadorRewardsStatus(walletAddress);
    lastPendingUsdt = rewardStatus.pendingUsdt;
    lastPaidByJagerUsdt = rewardStatus.paidUsdt;
    const resolvedAgentId = health.agentId ?? rewardStatus.agentIdFromApi;

    if (!rewardStatus.ok) {
      const errCode = rewardStatus.rateLimited
        ? 'JAGER_HTTP_429'
        : rewardStatus.httpStatus
          ? `JAGER_HTTP_${rewardStatus.httpStatus}`
          : 'JAGER_API_ERROR';
      lastTickOutcome = errCode;

      const res: ClaimRunResult = {
        reportStatus: 'ERROR',
        outcome: rewardStatus.rateLimited ? 'RATE_LIMITED' : 'API_ERROR',
        trigger,
        tickNumber: currentTick,
        checkedAt,
        intervalMinutes,
        walletAddress,
        walletConnected: true,
        agentId: resolvedAgentId,
        addressMatchesTarget: health.addressMatchesTarget,
        pendingUsdt: rewardStatus.pendingUsdt,
        paidByJagerUsdt: rewardStatus.paidUsdt,
        ambassadorMeta: rewardStatus.ambassadorMeta,
        balances: liveBalances,
        totalClaimedUsdt: snap.totalClaimedUsdt,
        totalClaimsCount: snap.totalClaimsCount,
        errorCode: errCode,
        message: `Failed fetching reward status from jager.live: ${rewardStatus.error ?? 'unknown API error'}`,
      };
      await deliverLoopReport(res);
      return res;
    }

    if (rewardStatus.rewardsPaused) {
      lastTickOutcome = 'REWARDS_PAUSED';
      const pauseDetail = rewardStatus.payoutsPausedReason
        ? ` (${rewardStatus.payoutsPausedReason})`
        : '';
      const res: ClaimRunResult = {
        reportStatus: 'NO_REWARD_OR_NO_FUND',
        outcome: 'PAUSED',
        trigger,
        tickNumber: currentTick,
        checkedAt,
        intervalMinutes,
        walletAddress,
        walletConnected: true,
        agentId: resolvedAgentId,
        addressMatchesTarget: health.addressMatchesTarget,
        pendingUsdt: rewardStatus.pendingUsdt,
        paidByJagerUsdt: rewardStatus.paidUsdt,
        ambassadorMeta: rewardStatus.ambassadorMeta,
        balances: liveBalances,
        totalClaimedUsdt: snap.totalClaimedUsdt,
        totalClaimsCount: snap.totalClaimsCount,
        errorCode: 'REWARDS_PAUSED',
        message: `Ambassador/referral payouts are currently paused on jager.live${pauseDetail}. Pending: $${rewardStatus.pendingUsdt.toFixed(4)} USDT.`,
      };
      await deliverLoopReport(res);
      return res;
    }

    if (rewardStatus.pendingUsdt < config.MIN_CLAIM_USDT) {
      lastTickOutcome = 'NO_REWARD';
      const res: ClaimRunResult = {
        reportStatus: 'NO_REWARD_OR_NO_FUND',
        outcome: 'NO_REWARD',
        trigger,
        tickNumber: currentTick,
        checkedAt,
        intervalMinutes,
        walletAddress,
        walletConnected: true,
        agentId: resolvedAgentId,
        addressMatchesTarget: health.addressMatchesTarget,
        pendingUsdt: rewardStatus.pendingUsdt,
        paidByJagerUsdt: rewardStatus.paidUsdt,
        ambassadorMeta: rewardStatus.ambassadorMeta,
        balances: liveBalances,
        totalClaimedUsdt: snap.totalClaimedUsdt,
        totalClaimsCount: snap.totalClaimsCount,
        message:
          rewardStatus.pendingUsdt <= 0
            ? '0 claimable reward ($0.0000 USDT) available on jager.live right now.'
            : `Claimable reward ($${rewardStatus.pendingUsdt.toFixed(4)} USDT) is below minimum threshold ($${config.MIN_CLAIM_USDT} USDT).`,
      };
      await deliverLoopReport(res);
      return res;
    }

    // 3. Check jager.live payer USDT fund availability
    const payerFund = await readPayerUsdtFormatted(rewardStatus.payerAddress);

    // 4. Execute claim (API-based first, with baw-signed on-chain claim support if required)
    let claimMode: 'API' | 'ONCHAIN_BAW' = 'API';
    let txHash: Hex | null = null;
    let expectedAmountStr = rewardStatus.pendingUsdt.toFixed(4);
    let unsignedTxToExecute: UnsignedClaimTx | null = rewardStatus.unsignedTx;

    const apiClaimRes = await requestAmbassadorRewardClaim(walletAddress);

    if (apiClaimRes.kind === 'API_CLAIMED') {
      claimMode = 'API';
      txHash = apiClaimRes.txHash;
      if (apiClaimRes.paidUsdt && Number(apiClaimRes.paidUsdt) > 0) {
        expectedAmountStr = Number(apiClaimRes.paidUsdt).toFixed(4);
      }
    } else if (apiClaimRes.kind === 'UNSIGNED_TX') {
      unsignedTxToExecute = apiClaimRes.tx;
      if (apiClaimRes.expectedUsdt && Number(apiClaimRes.expectedUsdt) > 0) {
        expectedAmountStr = Number(apiClaimRes.expectedUsdt).toFixed(4);
      }
    } else if (apiClaimRes.kind === 'NO_REWARD_OR_NO_FUND') {
      const isNoFund =
        apiClaimRes.code === 'NO_AVAILABLE_FUND' ||
        (payerFund !== null && payerFund.numeric < rewardStatus.pendingUsdt);
      lastTickOutcome = isNoFund ? 'NO_FUND' : apiClaimRes.code;

      const reasonText =
        isNoFund && payerFund
          ? `No available payout fund on jager.live payer wallet ($${payerFund.formatted} USDT available vs $${rewardStatus.pendingUsdt.toFixed(4)} USDT pending). API reason: ${apiClaimRes.reason}`
          : apiClaimRes.reason;

      const res: ClaimRunResult = {
        reportStatus: 'NO_REWARD_OR_NO_FUND',
        outcome: isNoFund
          ? 'NO_FUND'
          : apiClaimRes.code === 'REWARDS_PAUSED'
            ? 'PAUSED'
            : 'NO_REWARD',
        trigger,
        tickNumber: currentTick,
        checkedAt,
        intervalMinutes,
        walletAddress,
        walletConnected: true,
        agentId: resolvedAgentId,
        addressMatchesTarget: health.addressMatchesTarget,
        pendingUsdt: rewardStatus.pendingUsdt,
        paidByJagerUsdt: rewardStatus.paidUsdt,
        payerUsdtBalance: payerFund?.formatted ?? null,
        ambassadorMeta: rewardStatus.ambassadorMeta,
        balances: liveBalances,
        totalClaimedUsdt: snap.totalClaimedUsdt,
        totalClaimsCount: snap.totalClaimsCount,
        errorCode: isNoFund ? 'NO_AVAILABLE_FUND' : apiClaimRes.code,
        message: reasonText,
      };
      await deliverLoopReport(res);
      return res;
    } else if (apiClaimRes.kind === 'RETRYABLE') {
      if (payerFund !== null && payerFund.numeric < rewardStatus.pendingUsdt) {
        lastTickOutcome = 'NO_FUND';
        const res: ClaimRunResult = {
          reportStatus: 'NO_REWARD_OR_NO_FUND',
          outcome: 'NO_FUND',
          trigger,
          tickNumber: currentTick,
          checkedAt,
          intervalMinutes,
          walletAddress,
          walletConnected: true,
          agentId: resolvedAgentId,
          addressMatchesTarget: health.addressMatchesTarget,
          pendingUsdt: rewardStatus.pendingUsdt,
          paidByJagerUsdt: rewardStatus.paidUsdt,
          payerUsdtBalance: payerFund.formatted,
          ambassadorMeta: rewardStatus.ambassadorMeta,
          balances: liveBalances,
          totalClaimedUsdt: snap.totalClaimedUsdt,
          totalClaimsCount: snap.totalClaimsCount,
          errorCode: 'NO_AVAILABLE_FUND',
          message: `Pending $${rewardStatus.pendingUsdt.toFixed(4)} USDT, but jager.live payer wallet currently holds only $${payerFund.formatted} USDT (${apiClaimRes.reason}).`,
        };
        await deliverLoopReport(res);
        return res;
      }

      lastTickOutcome = apiClaimRes.code;
      const res: ClaimRunResult = {
        reportStatus: 'ERROR',
        outcome: apiClaimRes.rateLimited ? 'RATE_LIMITED' : 'API_ERROR',
        trigger,
        tickNumber: currentTick,
        checkedAt,
        intervalMinutes,
        walletAddress,
        walletConnected: true,
        agentId: resolvedAgentId,
        addressMatchesTarget: health.addressMatchesTarget,
        pendingUsdt: rewardStatus.pendingUsdt,
        paidByJagerUsdt: rewardStatus.paidUsdt,
        payerUsdtBalance: payerFund?.formatted ?? null,
        ambassadorMeta: rewardStatus.ambassadorMeta,
        balances: liveBalances,
        totalClaimedUsdt: snap.totalClaimedUsdt,
        totalClaimsCount: snap.totalClaimsCount,
        errorCode: apiClaimRes.code,
        message: apiClaimRes.reason,
      };
      await deliverLoopReport(res);
      return res;
    } else if (
      !unsignedTxToExecute &&
      config.AMBASSADOR_CLAIM_CONTRACT &&
      config.AMBASSADOR_CLAIM_CALLDATA
    ) {
      unsignedTxToExecute = {
        to: config.AMBASSADOR_CLAIM_CONTRACT,
        data: config.AMBASSADOR_CLAIM_CALLDATA,
        value: 0n,
      };
    } else if (!unsignedTxToExecute) {
      if (payerFund !== null && payerFund.numeric < rewardStatus.pendingUsdt) {
        lastTickOutcome = 'NO_FUND';
        const res: ClaimRunResult = {
          reportStatus: 'NO_REWARD_OR_NO_FUND',
          outcome: 'NO_FUND',
          trigger,
          tickNumber: currentTick,
          checkedAt,
          intervalMinutes,
          walletAddress,
          walletConnected: true,
          agentId: resolvedAgentId,
          addressMatchesTarget: health.addressMatchesTarget,
          pendingUsdt: rewardStatus.pendingUsdt,
          paidByJagerUsdt: rewardStatus.paidUsdt,
          payerUsdtBalance: payerFund.formatted,
          ambassadorMeta: rewardStatus.ambassadorMeta,
          balances: liveBalances,
          totalClaimedUsdt: snap.totalClaimedUsdt,
          totalClaimsCount: snap.totalClaimsCount,
          errorCode: 'NO_AVAILABLE_FUND',
          message: `Pending $${rewardStatus.pendingUsdt.toFixed(4)} USDT, but jager.live payer wallet holds $${payerFund.formatted} USDT (no available fund). ${apiClaimRes.reason}`,
        };
        await deliverLoopReport(res);
        return res;
      }

      lastTickOutcome = apiClaimRes.code;
      const res: ClaimRunResult = {
        reportStatus: 'ERROR',
        outcome: 'API_ERROR',
        trigger,
        tickNumber: currentTick,
        checkedAt,
        intervalMinutes,
        walletAddress,
        walletConnected: true,
        agentId: resolvedAgentId,
        addressMatchesTarget: health.addressMatchesTarget,
        pendingUsdt: rewardStatus.pendingUsdt,
        paidByJagerUsdt: rewardStatus.paidUsdt,
        payerUsdtBalance: payerFund?.formatted ?? null,
        ambassadorMeta: rewardStatus.ambassadorMeta,
        balances: liveBalances,
        totalClaimedUsdt: snap.totalClaimedUsdt,
        totalClaimsCount: snap.totalClaimsCount,
        errorCode: apiClaimRes.code,
        message: apiClaimRes.reason,
      };
      await deliverLoopReport(res);
      return res;
    }

    // 5. Optional baw-signed on-chain claim TX (LOW/MEDIUM gas only)
    if (!txHash && unsignedTxToExecute) {
      claimMode = 'ONCHAIN_BAW';

      if (
        health.devModeEnabled === false ||
        health.devModeExpired ||
        health.devModeBalanceExceeded ||
        health.quotaExhausted
      ) {
        const devMsg = health.devModeExpired
          ? 'Binance Agentic Wallet Developer Mode has expired. Re-enable Developer Mode for automatic on-chain claims.'
          : health.quotaExhausted
            ? 'Binance Agentic Wallet daily quota is exhausted.'
            : 'Binance Agentic Wallet Developer Mode is OFF. Enable Developer Mode for automatic on-chain claims.';
        lastTickOutcome = 'DEV_MODE_OFF';
        const res: ClaimRunResult = {
          reportStatus: 'ERROR',
          outcome: 'DEV_MODE_OFF',
          trigger,
          tickNumber: currentTick,
          checkedAt,
          intervalMinutes,
          walletAddress,
          walletConnected: true,
          agentId: resolvedAgentId,
          addressMatchesTarget: health.addressMatchesTarget,
          pendingUsdt: rewardStatus.pendingUsdt,
          paidByJagerUsdt: rewardStatus.paidUsdt,
          ambassadorMeta: rewardStatus.ambassadorMeta,
          balances: liveBalances,
          totalClaimedUsdt: snap.totalClaimedUsdt,
          totalClaimsCount: snap.totalClaimsCount,
          errorCode: 'DEV_MODE_OFF',
          message: devMsg,
        };
        await deliverLoopReport(res);
        return res;
      }

      const bnbWei = liveBalances?.bnbWei ?? 0n;
      if (bnbWei < config.MIN_BNB_GAS_WEI) {
        const gasMsg =
          `Insufficient BNB gas on ${walletAddress} for on-chain ambassador claim. ` +
          `Have ${Number(formatEther(bnbWei)).toFixed(6)} BNB, need ≥ ${Number(formatEther(config.MIN_BNB_GAS_WEI)).toFixed(6)} BNB (LOW/MEDIUM gas).`;
        lastTickOutcome = 'INSUFFICIENT_BNB_GAS';
        const res: ClaimRunResult = {
          reportStatus: 'ERROR',
          outcome: 'INSUFFICIENT_BNB_GAS',
          trigger,
          tickNumber: currentTick,
          checkedAt,
          intervalMinutes,
          walletAddress,
          walletConnected: true,
          agentId: resolvedAgentId,
          addressMatchesTarget: health.addressMatchesTarget,
          pendingUsdt: rewardStatus.pendingUsdt,
          paidByJagerUsdt: rewardStatus.paidUsdt,
          ambassadorMeta: rewardStatus.ambassadorMeta,
          balances: liveBalances,
          totalClaimedUsdt: snap.totalClaimedUsdt,
          totalClaimsCount: snap.totalClaimsCount,
          errorCode: 'INSUFFICIENT_BNB_GAS',
          message: gasMsg,
        };
        await deliverLoopReport(res);
        return res;
      }

      const sim = await simulateAndEstimateLowMediumGas({
        from: walletAddress,
        to: unsignedTxToExecute.to,
        data: unsignedTxToExecute.data,
        value: unsignedTxToExecute.value,
      });

      if (!sim.ok && sim.isRevert) {
        lastTickOutcome = 'SIMULATION_REVERTED';
        const res: ClaimRunResult = {
          reportStatus: 'ERROR',
          outcome: 'TX_REVERTED',
          trigger,
          tickNumber: currentTick,
          checkedAt,
          intervalMinutes,
          walletAddress,
          walletConnected: true,
          agentId: resolvedAgentId,
          addressMatchesTarget: health.addressMatchesTarget,
          pendingUsdt: rewardStatus.pendingUsdt,
          paidByJagerUsdt: rewardStatus.paidUsdt,
          ambassadorMeta: rewardStatus.ambassadorMeta,
          balances: liveBalances,
          totalClaimedUsdt: snap.totalClaimedUsdt,
          totalClaimsCount: snap.totalClaimsCount,
          errorCode: 'TX_SIMULATION_REVERTED',
          message: `On-chain claim simulation reverted: ${sim.error ?? 'reverted'}`,
        };
        await deliverLoopReport(res);
        return res;
      }

      try {
        const bawExec = await executeOnChainClaimViaBaw({
          walletAddress,
          to: unsignedTxToExecute.to,
          data: unsignedTxToExecute.data,
          value: unsignedTxToExecute.value,
          estimatedGas: sim.estimatedGas,
          fallbackGasLimit: sim.recommendedLowMediumGasLimit ?? 250_000,
          step: 'ambassador_onchain_claim',
        });
        txHash = bawExec.txHash;
      } catch (err) {
        const bawErr = err as BawError;
        const errMsg = bawErr.message ?? String(err);
        const isExpired = Boolean(bawErr.isSessionExpired || /SESSION_EXPIRED/i.test(errMsg));
        const isDevOff = /DEV_MODE_OFF|PENDING_CONFIRMATION/i.test(errMsg);
        const code = isExpired
          ? 'SESSION_EXPIRED'
          : isDevOff
            ? 'DEV_MODE_OFF'
            : 'ONCHAIN_EXEC_FAILED';
        lastTickOutcome = code;
        const res: ClaimRunResult = {
          reportStatus: 'ERROR',
          outcome: isExpired ? 'SESSION_EXPIRED' : isDevOff ? 'DEV_MODE_OFF' : 'ERROR',
          trigger,
          tickNumber: currentTick,
          checkedAt,
          intervalMinutes,
          walletAddress,
          walletConnected: !isExpired,
          agentId: resolvedAgentId,
          addressMatchesTarget: health.addressMatchesTarget,
          pendingUsdt: rewardStatus.pendingUsdt,
          paidByJagerUsdt: rewardStatus.paidUsdt,
          ambassadorMeta: rewardStatus.ambassadorMeta,
          balances: liveBalances,
          totalClaimedUsdt: snap.totalClaimedUsdt,
          totalClaimsCount: snap.totalClaimsCount,
          errorCode: code,
          message: errMsg,
        };
        await deliverLoopReport(res);
        return res;
      }
    }

    if (!txHash) {
      lastTickOutcome = 'NO_TX_HASH';
      const res: ClaimRunResult = {
        reportStatus: 'ERROR',
        outcome: 'ERROR',
        trigger,
        tickNumber: currentTick,
        checkedAt,
        intervalMinutes,
        walletAddress,
        walletConnected: true,
        agentId: resolvedAgentId,
        addressMatchesTarget: health.addressMatchesTarget,
        pendingUsdt: rewardStatus.pendingUsdt,
        paidByJagerUsdt: rewardStatus.paidUsdt,
        ambassadorMeta: rewardStatus.ambassadorMeta,
        balances: liveBalances,
        totalClaimedUsdt: snap.totalClaimedUsdt,
        totalClaimsCount: snap.totalClaimsCount,
        errorCode: 'NO_TX_HASH',
        message: 'Claim attempt completed without returning a transaction hash.',
      };
      await deliverLoopReport(res);
      return res;
    }

    // 6. Verify reward / USDT arrival on BSC Mainnet via viem
    const verification = await verifyRewardTxAndUsdtArrival({
      txHash,
      recipient: walletAddress,
      preClaimUsdtWei: liveBalances?.usdtWei ?? null,
      expectedAmountFallback: expectedAmountStr,
      timeoutMs: 90_000,
    });

    if (verification.reverted) {
      lastTickOutcome = 'TX_REVERTED';
      const res: ClaimRunResult = {
        reportStatus: 'ERROR',
        outcome: 'TX_REVERTED',
        trigger,
        tickNumber: currentTick,
        checkedAt,
        intervalMinutes,
        walletAddress,
        walletConnected: true,
        agentId: resolvedAgentId,
        addressMatchesTarget: health.addressMatchesTarget,
        claimMode,
        txHash,
        verifiedOnChain: false,
        pendingUsdt: rewardStatus.pendingUsdt,
        paidByJagerUsdt: rewardStatus.paidUsdt,
        ambassadorMeta: rewardStatus.ambassadorMeta,
        balances: verification.postBalances ?? liveBalances,
        totalClaimedUsdt: snap.totalClaimedUsdt,
        totalClaimsCount: snap.totalClaimsCount,
        errorCode: 'TX_REVERTED',
        message: `Claim transaction reverted on BSC Mainnet (${txHash}).`,
      };
      await deliverLoopReport(res);
      return res;
    }

    const claimedUsdt = verification.verifiedUsdtAmountFormatted;
    const postClaimBalances = verification.postBalances ?? liveBalances;

    // 7. Persist claim log & update cumulative totalClaimedUsdt
    const updatedState = await recordClaimSuccess({
      walletAddress,
      agentId: resolvedAgentId,
      amountUsdt: claimedUsdt,
      txHash,
      claimMode,
      verifiedOnChain: verification.confirmed,
      usdtBalanceAfter: postClaimBalances?.usdtFormatted ?? null,
      bnbBalanceAfter: postClaimBalances?.bnbFormatted ?? null,
      notes: verification.confirmed
        ? `Confirmed on block ${verification.blockNumber?.toString() ?? 'verified'}`
        : 'Broadcasted — receipt confirmation pending',
    });

    // 8. Immediately trigger Auto-Transfer to Secondary Wallet (still guarded by claimMutexActive!)
    const autoTransfer = await executeUsdtTransferToSecondaryWallet({
      triggerMode: 'AUTO_POST_CLAIM',
      preHealth: health,
    });

    const finalBalances = autoTransfer.postBalances ?? postClaimBalances;

    lastTickOutcome =
      autoTransfer.status === 'TRANSFERRED'
        ? 'CLAIMED_AND_TRANSFERRED'
        : autoTransfer.status === 'FAILED'
          ? 'CLAIMED_TRANSFER_FAILED'
          : 'CLAIMED';
    lastPendingUsdt = 0;

    const result: ClaimRunResult = {
      reportStatus: 'CLAIMED',
      outcome: 'CLAIMED',
      trigger,
      tickNumber: currentTick,
      checkedAt,
      intervalMinutes,
      walletAddress,
      walletConnected: true,
      agentId: resolvedAgentId,
      addressMatchesTarget: health.addressMatchesTarget,
      claimMode,
      claimedUsdt,
      txHash,
      verifiedOnChain: verification.confirmed,
      pendingUsdt: 0,
      paidByJagerUsdt: rewardStatus.paidUsdt + Number(claimedUsdt),
      payerUsdtBalance: payerFund?.formatted ?? null,
      ambassadorMeta: rewardStatus.ambassadorMeta,
      balances: finalBalances,
      autoTransfer,
      totalClaimedUsdt: updatedState.totalClaimedUsdt,
      totalClaimsCount: updatedState.totalClaimsCount,
      message: `Successfully claimed $${claimedUsdt} USDT on BSC Mainnet!`,
    };

    await deliverLoopReport(result);
    return result;
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    lastTickOutcome = 'UNEXPECTED_ERROR';
    logger.error({ err: msg, trigger }, 'Unexpected error during ambassador claim cycle');

    const fallbackAddress = config.TARGET_REFERRER_ADDRESS;
    const fallbackBalances = await readWalletBalances(fallbackAddress).catch(() => null);
    const res: ClaimRunResult = {
      reportStatus: 'ERROR',
      outcome: 'ERROR',
      trigger,
      tickNumber: currentTick,
      checkedAt,
      intervalMinutes,
      walletAddress: fallbackAddress,
      walletConnected: Boolean(snap.pairedWalletAddress),
      agentId: snap.pairedAgentId,
      addressMatchesTarget:
        snap.pairedWalletAddress?.toLowerCase() === config.TARGET_REFERRER_ADDRESS.toLowerCase(),
      pendingUsdt: lastPendingUsdt,
      paidByJagerUsdt: lastPaidByJagerUsdt,
      balances: fallbackBalances,
      totalClaimedUsdt: snap.totalClaimedUsdt,
      totalClaimsCount: snap.totalClaimsCount,
      errorCode: 'UNEXPECTED_ERROR',
      message: `Unexpected claim error: ${msg.slice(0, 220)}`,
    };
    await deliverLoopReport(res);
    return res;
  } finally {
    claimMutexActive = false;
  }
}

// ─── Customizable Interval (1m / 5m / 10m / 15m) Auto-Claim Scheduler ────────

function scheduleNextLoopTick(): void {
  if (!loopActive) {
    nextTickAt = null;
    return;
  }
  if (loopTimer) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }

  const delayMs = getActiveIntervalMs();
  nextTickAt = new Date(Date.now() + delayMs).toISOString();

  loopTimer = setTimeout(() => {
    loopTimer = null;
    void (async () => {
      try {
        await runSingleClaimCycle('loop');
      } finally {
        scheduleNextLoopTick();
      }
    })();
  }, delayMs);
}

/**
 * Updates and persists the claim loop interval (`1 | 5 | 10 | 15` minutes).
 * If the auto-claim loop is currently running, reschedules immediately.
 */
export async function updateClaimIntervalMinutes(minutes: ClaimIntervalMinutes): Promise<{
  intervalMinutes: ClaimIntervalMinutes;
  intervalMs: number;
  loopActive: boolean;
  nextTickAt: string | null;
}> {
  await setClaimIntervalMinutes(minutes);
  if (loopActive) {
    scheduleNextLoopTick();
  }
  logger.info(
    { intervalMinutes: minutes, intervalMs: minutes * 60_000, loopActive, nextTickAt },
    'Updated Ambassador Auto-Claim interval',
  );
  return {
    intervalMinutes: minutes,
    intervalMs: minutes * 60_000,
    loopActive,
    nextTickAt,
  };
}

/**
 * Enables and starts the Ambassador Auto-Claim Loop using the persisted interval
 * (`1 | 5 | 10 | 15` minutes) and persists `autoClaimEnabled = true`.
 */
export async function startAutoClaimLoop(runImmediateCheck = true): Promise<void> {
  await setAutoClaimEnabled(true);
  const intervalMinutes = getClaimIntervalMinutes();

  if (loopActive) {
    logger.info({ intervalMinutes }, 'Auto-claim loop already active');
    return;
  }

  loopActive = true;
  logger.info(
    { intervalMinutes, intervalMs: intervalMinutes * 60_000 },
    'Started Ambassador Auto-Claim Loop',
  );

  if (runImmediateCheck) {
    nextTickAt = new Date().toISOString();
    void (async () => {
      try {
        await runSingleClaimCycle('loop');
      } finally {
        scheduleNextLoopTick();
      }
    })();
  } else {
    scheduleNextLoopTick();
  }
}

/**
 * Stops the Auto-Claim Loop and persists `autoClaimEnabled = false`.
 */
export async function stopAutoClaimLoop(): Promise<void> {
  loopActive = false;
  nextTickAt = null;
  if (loopTimer) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
  await setAutoClaimEnabled(false);
  logger.info('Stopped Ambassador Auto-Claim Loop');
}

/**
 * Stops the timer cleanly on process shutdown WITHOUT clearing persisted `autoClaimEnabled`.
 */
export function haltLoopTimerForShutdown(): void {
  loopActive = false;
  nextTickAt = null;
  if (loopTimer) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
}

/**
 * Resumes the loop on bot startup if `autoClaimEnabled` was persisted as `true`.
 */
export async function resumeAutoClaimLoopIfEnabled(): Promise<boolean> {
  const snap = getStateSnapshot();
  if (!snap.autoClaimEnabled) {
    logger.info(
      { claimIntervalMinutes: snap.claimIntervalMinutes },
      'autoClaimEnabled is false — waiting for admin /start_loop',
    );
    return false;
  }
  await startAutoClaimLoop(true);
  return true;
}
