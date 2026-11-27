import { formatEther, formatUnits, parseUnits, type Address, type Hex } from 'viem';
import { config, CONTRACTS } from './config';
import { logger } from './logger';
import {
  buildUsdtTransferCalldata,
  readUsdtDecimals,
  readWalletBalances,
  simulateAndEstimateLowMediumGas,
  verifyUsdtTransferOnChain,
  type WalletBalances,
} from './bsc';
import {
  ensureAmbassadorSessionActive,
  executeOnChainClaimViaBaw,
  type AmbassadorWalletHealth,
  type BawError,
} from './wallet';
import {
  getAutoTransferSettings,
  getStateSnapshot,
  parseAndFormatTransferAmountUsdt,
  recordTransferLog,
} from './storage';

export type TransferTriggerMode = 'AUTO_POST_CLAIM' | 'MANUAL_TEST';

export interface AutoTransferResult {
  status: 'TRANSFERRED' | 'SKIPPED' | 'FAILED';
  triggerMode: TransferTriggerMode;
  code: string;
  fromWallet: Address | null;
  toWallet: Address | null;
  amountUsdt: string;
  txHash?: Hex;
  verifiedOnChain: boolean;
  exactLogMatch?: boolean;
  postBalances: WalletBalances | null;
  totalTransferredUsdt?: string;
  totalTransfersCount?: number;
  message: string;
}

/**
 * Executes a BEP-20 USDT (`0x55d398326f99059fF775485246999027B3197955`) transfer on
 * BSC Mainnet (`chainId: 56`) from the connected Binance Agentic Wallet (`ambassador-main`)
 * to the admin-configured Secondary Wallet using LOW/MEDIUM gas only.
 */
export async function executeUsdtTransferToSecondaryWallet(opts: {
  triggerMode: TransferTriggerMode;
  preHealth?: AmbassadorWalletHealth;
}): Promise<AutoTransferResult> {
  const settings = getAutoTransferSettings();
  const snap = getStateSnapshot();

  // Guard 1: Auto-Transfer enabled (only enforced for automatic post-claim runs)
  if (opts.triggerMode === 'AUTO_POST_CLAIM' && !settings.autoTransferEnabled) {
    return {
      status: 'SKIPPED',
      triggerMode: opts.triggerMode,
      code: 'AUTO_TRANSFER_OFF',
      fromWallet: opts.preHealth?.walletAddress ?? null,
      toWallet: settings.secondaryWalletAddress,
      amountUsdt: settings.transferAmountUsdt,
      verifiedOnChain: false,
      postBalances: null,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message: 'Auto-Transfer is currently turned OFF (/toggle_auto_transfer).',
    };
  }

  // Guard 2: Secondary wallet configured
  const toWallet = settings.secondaryWalletAddress;
  if (!toWallet) {
    return {
      status: 'SKIPPED',
      triggerMode: opts.triggerMode,
      code: 'NO_SECONDARY_WALLET',
      fromWallet: opts.preHealth?.walletAddress ?? null,
      toWallet: null,
      amountUsdt: settings.transferAmountUsdt,
      verifiedOnChain: false,
      postBalances: null,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message: 'No Secondary Wallet address is set. Configure one with /set_transfer_wallet.',
    };
  }

  // Guard 3: Configured transfer amount > 0
  const parsedAmount = parseAndFormatTransferAmountUsdt(settings.transferAmountUsdt);
  if (!parsedAmount.ok) {
    return {
      status: 'SKIPPED',
      triggerMode: opts.triggerMode,
      code: 'INVALID_TRANSFER_AMOUNT',
      fromWallet: opts.preHealth?.walletAddress ?? null,
      toWallet,
      amountUsdt: settings.transferAmountUsdt,
      verifiedOnChain: false,
      postBalances: null,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message: `Transfer amount is not set (> 0 USDT required). Configure with /set_transfer_amount.`,
    };
  }

  // Guard 4: Active BAW session & Developer Mode
  const health = opts.preHealth?.connected
    ? opts.preHealth
    : await ensureAmbassadorSessionActive();

  if (!health.connected || !health.walletAddress) {
    const code = health.sessionExpired ? 'SESSION_EXPIRED' : 'WALLET_DISCONNECTED';
    const message =
      health.error ??
      'SESSION_EXPIRED: Ambassador Binance Agentic Wallet is disconnected. Tap /connect.';
    await recordTransferLog({
      fromWallet: health.walletAddress ?? 'unknown',
      toWallet,
      amountUsdt: parsedAmount.amount,
      txHash: null,
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      verifiedOnChain: false,
      usdtBalanceAfter: null,
      bnbBalanceAfter: null,
      errorCode: code,
      notes: message,
    });
    return {
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      code,
      fromWallet: health.walletAddress,
      toWallet,
      amountUsdt: parsedAmount.amount,
      verifiedOnChain: false,
      postBalances: null,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message,
    };
  }

  const fromWallet = health.walletAddress;

  // Guard 5: Prevent accidental self-transfer
  if (fromWallet.toLowerCase() === toWallet.toLowerCase()) {
    return {
      status: 'SKIPPED',
      triggerMode: opts.triggerMode,
      code: 'SAME_AS_SOURCE_WALLET',
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      verifiedOnChain: false,
      postBalances: await readWalletBalances(fromWallet).catch(() => null),
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message: 'Secondary Wallet matches the connected Referrer Wallet; skipped self-transfer.',
    };
  }

  // Guard 6: Developer Mode enabled for automated baw contract-call signing
  if (
    health.devModeEnabled === false ||
    health.devModeExpired ||
    health.devModeBalanceExceeded ||
    health.quotaExhausted
  ) {
    const message = health.devModeExpired
      ? 'Binance Agentic Wallet Developer Mode has expired. Re-enable Developer Mode for automatic USDT transfers.'
      : health.devModeBalanceExceeded
        ? 'Binance Agentic Wallet Developer Mode balance cap exceeded.'
        : health.quotaExhausted
          ? 'Binance Agentic Wallet daily quota exhausted.'
          : 'Binance Agentic Wallet Developer Mode is OFF. Turn ON Developer Mode in Binance App for automatic USDT transfers.';
    const liveBalances = await readWalletBalances(fromWallet).catch(() => null);
    await recordTransferLog({
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      txHash: null,
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      verifiedOnChain: false,
      usdtBalanceAfter: liveBalances?.usdtFormatted ?? null,
      bnbBalanceAfter: liveBalances?.bnbFormatted ?? null,
      errorCode: 'DEV_MODE_OFF',
      notes: message,
    });
    return {
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      code: 'DEV_MODE_OFF',
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      verifiedOnChain: false,
      postBalances: liveBalances,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message,
    };
  }

  // Guard 7: Verify live BSC Mainnet BEP-20 USDT & BNB gas balances
  const usdtDecimals = await readUsdtDecimals();
  const amountWei = parseUnits(parsedAmount.amount, usdtDecimals);

  let balances = await readWalletBalances(fromWallet).catch(() => null);
  // Brief retry if running right after a claim and load-balanced BSC RPC hasn't caught up yet
  if (opts.triggerMode === 'AUTO_POST_CLAIM' && (!balances || balances.usdtWei < amountWei)) {
    await new Promise((r) => setTimeout(r, 1_800));
    balances = await readWalletBalances(fromWallet).catch(() => balances);
  }

  if (!balances) {
    const message = 'Could not read live BSC Mainnet USDT/BNB balances before auto-transfer.';
    await recordTransferLog({
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      txHash: null,
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      verifiedOnChain: false,
      usdtBalanceAfter: null,
      bnbBalanceAfter: null,
      errorCode: 'RPC_BALANCE_READ_FAILED',
      notes: message,
    });
    return {
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      code: 'RPC_BALANCE_READ_FAILED',
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      verifiedOnChain: false,
      postBalances: null,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message,
    };
  }

  if (balances.usdtWei < amountWei) {
    const have = Number(formatUnits(balances.usdtWei, usdtDecimals)).toFixed(4);
    const message = `Insufficient BEP-20 USDT balance for transfer: have $${have} USDT, need $${parsedAmount.amount} USDT.`;
    await recordTransferLog({
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      txHash: null,
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      verifiedOnChain: false,
      usdtBalanceAfter: balances.usdtFormatted,
      bnbBalanceAfter: balances.bnbFormatted,
      errorCode: 'INSUFFICIENT_USDT',
      notes: message,
    });
    return {
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      code: 'INSUFFICIENT_USDT',
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      verifiedOnChain: false,
      postBalances: balances,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message,
    };
  }

  if (balances.bnbWei < config.MIN_BNB_GAS_WEI) {
    const haveBnb = Number(formatEther(balances.bnbWei)).toFixed(6);
    const needBnb = Number(formatEther(config.MIN_BNB_GAS_WEI)).toFixed(6);
    const message = `Insufficient BNB gas for BEP-20 USDT transfer: have ${haveBnb} BNB, need ≥ ${needBnb} BNB (LOW/MEDIUM gas).`;
    await recordTransferLog({
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      txHash: null,
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      verifiedOnChain: false,
      usdtBalanceAfter: balances.usdtFormatted,
      bnbBalanceAfter: balances.bnbFormatted,
      errorCode: 'INSUFFICIENT_BNB_GAS',
      notes: message,
    });
    return {
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      code: 'INSUFFICIENT_BNB_GAS',
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      verifiedOnChain: false,
      postBalances: balances,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message,
    };
  }

  // Build ERC-20 transfer(toWallet, amountWei) calldata & simulate with LOW/MEDIUM gas
  const calldata = buildUsdtTransferCalldata(toWallet, amountWei);
  const sim = await simulateAndEstimateLowMediumGas({
    from: fromWallet,
    to: CONTRACTS.USDT,
    data: calldata,
    value: 0n,
  });

  if (!sim.ok && sim.isRevert) {
    const message = `BEP-20 USDT transfer simulation reverted: ${sim.error ?? 'reverted'}`;
    await recordTransferLog({
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      txHash: null,
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      verifiedOnChain: false,
      usdtBalanceAfter: balances.usdtFormatted,
      bnbBalanceAfter: balances.bnbFormatted,
      errorCode: 'TX_SIMULATION_REVERTED',
      notes: message,
    });
    return {
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      code: 'TX_SIMULATION_REVERTED',
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      verifiedOnChain: false,
      postBalances: balances,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message,
    };
  }

  // Execute BEP-20 USDT transfer via isolated `ambassador-main` BAW session (LOW/MEDIUM gas only)
  let txHash: Hex;
  try {
    const execRes = await executeOnChainClaimViaBaw({
      walletAddress: fromWallet,
      to: CONTRACTS.USDT,
      data: calldata,
      value: 0n,
      estimatedGas: sim.estimatedGas,
      fallbackGasLimit: sim.recommendedLowMediumGasLimit ?? 100_000,
      step:
        opts.triggerMode === 'AUTO_POST_CLAIM'
          ? 'auto_transfer_usdt'
          : 'manual_test_transfer_usdt',
    });
    txHash = execRes.txHash;
  } catch (err) {
    const bawErr = err as BawError;
    const msg = bawErr.message ?? String(err);
    const isExpired = Boolean(bawErr.isSessionExpired || /SESSION_EXPIRED/i.test(msg));
    const isDevOff = /DEV_MODE_OFF|PENDING_CONFIRMATION/i.test(msg);
    const code = isExpired
      ? 'SESSION_EXPIRED'
      : isDevOff
        ? 'DEV_MODE_OFF'
        : 'TRANSFER_EXEC_FAILED';

    logger.error({ code, fromWallet, toWallet, amountUsdt: parsedAmount.amount, err: msg }, 'BAW USDT transfer failed');

    await recordTransferLog({
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      txHash: null,
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      verifiedOnChain: false,
      usdtBalanceAfter: balances.usdtFormatted,
      bnbBalanceAfter: balances.bnbFormatted,
      errorCode: code,
      notes: msg.slice(0, 260),
    });

    return {
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      code,
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      verifiedOnChain: false,
      postBalances: balances,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message: msg.slice(0, 260),
    };
  }

  // Verify BSC Mainnet receipt, exact ERC-20 Transfer log, and updated balances
  const verification = await verifyUsdtTransferOnChain({
    txHash,
    from: fromWallet,
    to: toWallet,
    expectedAmountWei: amountWei,
    timeoutMs: 90_000,
  });

  const postBalances = verification.postBalances ?? balances;

  if (verification.reverted) {
    const message = `BEP-20 USDT transfer TX reverted on BSC Mainnet (${txHash}).`;
    await recordTransferLog({
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      txHash,
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      verifiedOnChain: false,
      usdtBalanceAfter: postBalances.usdtFormatted,
      bnbBalanceAfter: postBalances.bnbFormatted,
      errorCode: 'TX_REVERTED',
      notes: message,
    });
    return {
      status: 'FAILED',
      triggerMode: opts.triggerMode,
      code: 'TX_REVERTED',
      fromWallet,
      toWallet,
      amountUsdt: parsedAmount.amount,
      txHash,
      verifiedOnChain: false,
      exactLogMatch: false,
      postBalances,
      totalTransferredUsdt: snap.totalTransferredUsdt,
      totalTransfersCount: snap.totalTransfersCount,
      message,
    };
  }

  const updatedState = await recordTransferLog({
    fromWallet,
    toWallet,
    amountUsdt: parsedAmount.amount,
    txHash,
    status: 'TRANSFERRED',
    triggerMode: opts.triggerMode,
    verifiedOnChain: verification.confirmed,
    usdtBalanceAfter: postBalances.usdtFormatted,
    bnbBalanceAfter: postBalances.bnbFormatted,
    errorCode: null,
    notes: verification.confirmed
      ? `Confirmed on block ${verification.blockNumber?.toString() ?? 'verified'} (exactLogMatch=${verification.exactLogMatch})`
      : 'Broadcasted — confirmation pending',
  });

  return {
    status: 'TRANSFERRED',
    triggerMode: opts.triggerMode,
    code: 'TRANSFERRED',
    fromWallet,
    toWallet,
    amountUsdt: parsedAmount.amount,
    txHash,
    verifiedOnChain: verification.confirmed,
    exactLogMatch: verification.exactLogMatch,
    postBalances,
    totalTransferredUsdt: updatedState.totalTransferredUsdt,
    totalTransfersCount: updatedState.totalTransfersCount,
    message: verification.confirmed
      ? `Transferred $${parsedAmount.amount} USDT to ${toWallet} (confirmed on BSC Mainnet).`
      : `Transfer of $${parsedAmount.amount} USDT broadcasted to ${toWallet} (confirmation pending).`,
  };
}
