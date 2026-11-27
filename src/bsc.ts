import {
  createPublicClient,
  decodeEventLog,
  encodeFunctionData,
  erc20Abi,
  fallback,
  formatEther,
  formatUnits,
  getAddress,
  http,
  isAddress,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { bsc } from 'viem/chains';
import { config, CONTRACTS } from './config';
import { logger } from './logger';

const RPC_URLS = [
  ...new Set([
    config.BSC_RPC_URL,
    'https://bsc-dataseed.binance.org',
    'https://bsc-dataseed1.defibit.io',
    'https://bsc-dataseed1.ninicoin.io',
  ]),
];

export const bscClient = createPublicClient({
  chain: bsc,
  transport: fallback(
    RPC_URLS.map((url) =>
      http(url, {
        timeout: 15_000,
        retryCount: 1,
      }),
    ),
    { rank: false },
  ),
});

const JAGENT_MINT_READ_ABI = parseAbi([
  'function paused() external view returns (bool)',
  'function opened() external view returns (bool)',
  'function totalMinted() external view returns (uint256)',
  'function registrar() external view returns (address)',
]);

const AGENT_REGISTRY_READ_ABI = parseAbi([
  'function handleOf(address owner) external view returns (string)',
]);

// LOW / MEDIUM gas safety bounds for BSC Mainnet (chainId 56)
export const MIN_GAS_LIMIT = 21_000n;
export const MAX_LOW_MEDIUM_GAS_LIMIT = 1_500_000n;
export const LOW_MEDIUM_GAS_BUFFER_BPS = 12_500n; // +25% over RPC estimate

let cachedUsdtDecimals: number | null = null;
let cachedRegistrarAddress: Address | null = null;

export function normalizeEvmAddress(raw: string, label = 'address'): Address {
  const trimmed = raw.trim();
  if (!isAddress(trimmed, { strict: false })) {
    throw new Error(`Invalid EVM ${label}: "${raw}"`);
  }
  return getAddress(trimmed.toLowerCase() as Address);
}

export async function readUsdtDecimals(): Promise<number> {
  if (cachedUsdtDecimals !== null) return cachedUsdtDecimals;
  try {
    const dec = await bscClient.readContract({
      address: CONTRACTS.USDT,
      abi: erc20Abi,
      functionName: 'decimals',
    });
    if (Number.isInteger(dec) && dec >= 6 && dec <= 18) {
      cachedUsdtDecimals = dec;
      return dec;
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'Failed reading BSC USDT decimals — using 18');
  }
  return 18;
}

export interface WalletBalances {
  usdtWei: bigint;
  usdtDecimals: number;
  usdtFormatted: string;
  bnbWei: bigint;
  bnbFormatted: string;
  jagentWei: bigint;
  jagentFormatted: string;
}

export async function readWalletBalances(rawAddress: string): Promise<WalletBalances> {
  const owner = normalizeEvmAddress(rawAddress, 'readWalletBalances.address');
  const [usdtDecimals, usdtWei, bnbWei, jagentWei] = await Promise.all([
    readUsdtDecimals(),
    bscClient.readContract({
      address: CONTRACTS.USDT,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    }),
    bscClient.getBalance({ address: owner }),
    bscClient
      .readContract({
        address: CONTRACTS.JAGENT_TOKEN,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [owner],
      })
      .catch(() => 0n),
  ]);

  return {
    usdtWei,
    usdtDecimals,
    usdtFormatted: Number(formatUnits(usdtWei, usdtDecimals)).toFixed(4),
    bnbWei,
    bnbFormatted: Number(formatEther(bnbWei)).toFixed(6),
    jagentWei,
    jagentFormatted: Number(formatUnits(jagentWei, 18)).toFixed(2),
  };
}

export async function readUsdtBalanceWei(rawAddress: string): Promise<bigint> {
  const owner = normalizeEvmAddress(rawAddress, 'readUsdtBalanceWei.address');
  return bscClient.readContract({
    address: CONTRACTS.USDT,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [owner],
  });
}

export async function readBnbBalanceWei(rawAddress: string): Promise<bigint> {
  const owner = normalizeEvmAddress(rawAddress, 'readBnbBalanceWei.address');
  return bscClient.getBalance({ address: owner });
}

export interface MintContractStatus {
  available: boolean;
  paused: boolean | null;
  opened: boolean | null;
  totalMinted: bigint | null;
  registrarAddress: Address | null;
}

export async function readMintContractStatus(): Promise<MintContractStatus> {
  try {
    const [paused, opened, totalMinted, registrarRaw] = await Promise.all([
      bscClient.readContract({
        address: CONTRACTS.MINT_CONTRACT,
        abi: JAGENT_MINT_READ_ABI,
        functionName: 'paused',
      }),
      bscClient.readContract({
        address: CONTRACTS.MINT_CONTRACT,
        abi: JAGENT_MINT_READ_ABI,
        functionName: 'opened',
      }),
      bscClient.readContract({
        address: CONTRACTS.MINT_CONTRACT,
        abi: JAGENT_MINT_READ_ABI,
        functionName: 'totalMinted',
      }),
      bscClient.readContract({
        address: CONTRACTS.MINT_CONTRACT,
        abi: JAGENT_MINT_READ_ABI,
        functionName: 'registrar',
      }),
    ]);

    const registrarAddress =
      registrarRaw && registrarRaw !== '0x0000000000000000000000000000000000000000'
        ? normalizeEvmAddress(registrarRaw, 'JagentMintV2.registrar')
        : null;

    if (registrarAddress) {
      cachedRegistrarAddress = registrarAddress;
    }

    return {
      available: true,
      paused,
      opened,
      totalMinted,
      registrarAddress,
    };
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'readMintContractStatus failed (non-fatal)');
    return {
      available: false,
      paused: null,
      opened: null,
      totalMinted: null,
      registrarAddress: cachedRegistrarAddress,
    };
  }
}

export async function readOnChainAgentHandle(rawWalletAddress: string): Promise<string | null> {
  try {
    const wallet = normalizeEvmAddress(rawWalletAddress, 'readOnChainAgentHandle.wallet');
    if (!cachedRegistrarAddress) {
      const reg = await bscClient.readContract({
        address: CONTRACTS.MINT_CONTRACT,
        abi: JAGENT_MINT_READ_ABI,
        functionName: 'registrar',
      });
      if (reg && reg !== '0x0000000000000000000000000000000000000000') {
        cachedRegistrarAddress = normalizeEvmAddress(reg, 'JagentMintV2.registrar');
      }
    }
    if (!cachedRegistrarAddress) return null;

    const handle = await bscClient.readContract({
      address: cachedRegistrarAddress,
      abi: AGENT_REGISTRY_READ_ABI,
      functionName: 'handleOf',
      args: [wallet],
    });
    const clean = handle.trim();
    return clean.length > 0 ? clean : null;
  } catch (err) {
    logger.debug({ err: (err as Error).message }, 'readOnChainAgentHandle lookup skipped');
    return null;
  }
}

export interface SimulationAndGasResult {
  ok: boolean;
  isRevert: boolean;
  estimatedGas?: bigint;
  recommendedLowMediumGasLimit?: number;
  gasPriceWei?: bigint;
  error?: string;
}

/**
 * Simulates an on-chain claim call via viem and computes a LOW/MEDIUM gasLimit
 * (RPC estimate × 1.25, strictly capped to [21_000, 1_500_000]).
 */
export async function simulateAndEstimateLowMediumGas(params: {
  from: Address;
  to: Address;
  data: Hex;
  value?: bigint;
}): Promise<SimulationAndGasResult> {
  const value = params.value ?? 0n;
  try {
    await bscClient.call({
      account: params.from,
      to: params.to,
      data: params.data,
      value,
    });

    const [estimatedGas, gasPriceWei] = await Promise.all([
      bscClient.estimateGas({
        account: params.from,
        to: params.to,
        data: params.data,
        value,
      }),
      bscClient.getGasPrice().catch(() => 1_000_000_000n),
    ]);

    const buffered = (estimatedGas * LOW_MEDIUM_GAS_BUFFER_BPS + 9_999n) / 10_000n;
    const clamped =
      buffered < MIN_GAS_LIMIT
        ? MIN_GAS_LIMIT
        : buffered > MAX_LOW_MEDIUM_GAS_LIMIT
          ? MAX_LOW_MEDIUM_GAS_LIMIT
          : buffered;

    return {
      ok: true,
      isRevert: false,
      estimatedGas,
      recommendedLowMediumGasLimit: Number(clamped),
      gasPriceWei,
    };
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    const isRevert = /revert|execution reverted|CustomError|insufficient|VM Exception/i.test(msg);
    return {
      ok: false,
      isRevert,
      error: msg.replace(/\s+/g, ' ').slice(0, 260),
    };
  }
}

export interface RewardArrivalVerification {
  confirmed: boolean;
  reverted: boolean;
  timedOut: boolean;
  blockNumber: bigint | null;
  gasUsed: bigint | null;
  usdtReceivedFromLogsWei: bigint;
  usdtBalanceDeltaWei: bigint;
  verifiedUsdtAmountFormatted: string;
  postBalances: WalletBalances | null;
}

/**
 * Waits for a BSC Mainnet transaction receipt using viem, decodes BEP-20 USDT
 * Transfer logs to `recipient`, and cross-checks live USDT & BNB balances.
 */
export async function verifyRewardTxAndUsdtArrival(params: {
  txHash: Hex;
  recipient: Address;
  preClaimUsdtWei: bigint | null;
  expectedAmountFallback?: string;
  timeoutMs?: number;
}): Promise<RewardArrivalVerification> {
  const timeoutMs = params.timeoutMs ?? 90_000;
  const recipientLower = params.recipient.toLowerCase();
  const usdtLower = CONTRACTS.USDT.toLowerCase();
  const usdtDecimals = await readUsdtDecimals();

  try {
    const receipt = await bscClient.waitForTransactionReceipt({
      hash: params.txHash,
      confirmations: 1,
      pollingInterval: 2_000,
      timeout: timeoutMs,
    });

    if (receipt.status !== 'success') {
      const postBalances = await readWalletBalances(params.recipient).catch(() => null);
      return {
        confirmed: false,
        reverted: true,
        timedOut: false,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed,
        usdtReceivedFromLogsWei: 0n,
        usdtBalanceDeltaWei: 0n,
        verifiedUsdtAmountFormatted: '0.0000',
        postBalances,
      };
    }

    let usdtReceivedFromLogsWei = 0n;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== usdtLower) continue;
      try {
        const decoded = decodeEventLog({
          abi: erc20Abi,
          data: log.data,
          topics: log.topics,
        });
        if (decoded.eventName === 'Transfer') {
          const toAddr = String(decoded.args.to).toLowerCase();
          if (toAddr === recipientLower) {
            usdtReceivedFromLogsWei += decoded.args.value;
          }
        }
      } catch {
        // Ignore non-Transfer logs
      }
    }

    const postBalances = await readWalletBalances(params.recipient).catch(() => null);
    const usdtBalanceDeltaWei =
      postBalances && params.preClaimUsdtWei !== null && postBalances.usdtWei > params.preClaimUsdtWei
        ? postBalances.usdtWei - params.preClaimUsdtWei
        : 0n;

    const bestUsdtWei =
      usdtReceivedFromLogsWei > 0n ? usdtReceivedFromLogsWei : usdtBalanceDeltaWei;
    const verifiedUsdtAmountFormatted =
      bestUsdtWei > 0n
        ? Number(formatUnits(bestUsdtWei, usdtDecimals)).toFixed(4)
        : params.expectedAmountFallback
          ? Number(params.expectedAmountFallback).toFixed(4)
          : '0.0000';

    logger.info(
      {
        txHash: params.txHash,
        blockNumber: receipt.blockNumber.toString(),
        gasUsed: receipt.gasUsed.toString(),
        usdtReceivedFromLogs: formatUnits(usdtReceivedFromLogsWei, usdtDecimals),
        usdtBalanceDelta: formatUnits(usdtBalanceDeltaWei, usdtDecimals),
      },
      'Verified ambassador reward TX & USDT arrival on BSC Mainnet',
    );

    return {
      confirmed: true,
      reverted: false,
      timedOut: false,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
      usdtReceivedFromLogsWei,
      usdtBalanceDeltaWei,
      verifiedUsdtAmountFormatted,
      postBalances,
    };
  } catch (err) {
    logger.warn(
      { txHash: params.txHash, err: (err as Error).message },
      'waitForTransactionReceipt timed out or errored — checking balance delta',
    );
    const postBalances = await readWalletBalances(params.recipient).catch(() => null);
    const usdtBalanceDeltaWei =
      postBalances && params.preClaimUsdtWei !== null && postBalances.usdtWei > params.preClaimUsdtWei
        ? postBalances.usdtWei - params.preClaimUsdtWei
        : 0n;

    return {
      confirmed: usdtBalanceDeltaWei > 0n,
      reverted: false,
      timedOut: usdtBalanceDeltaWei === 0n,
      blockNumber: null,
      gasUsed: null,
      usdtReceivedFromLogsWei: 0n,
      usdtBalanceDeltaWei,
      verifiedUsdtAmountFormatted:
        usdtBalanceDeltaWei > 0n
          ? Number(formatUnits(usdtBalanceDeltaWei, usdtDecimals)).toFixed(4)
          : params.expectedAmountFallback
            ? Number(params.expectedAmountFallback).toFixed(4)
            : '0.0000',
      postBalances,
    };
  }
}

/**
 * Encodes BEP-20 USDT (`0x55d398326f99059fF775485246999027B3197955`) `transfer(to, amountWei)`
 * calldata using viem for safe execution via Binance Agentic Wallet (`baw contract-call`).
 */
export function buildUsdtTransferCalldata(recipient: Address, amountWei: bigint): Hex {
  const to = normalizeEvmAddress(recipient, 'buildUsdtTransferCalldata.recipient');
  return encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [to, amountWei],
  });
}

export interface UsdtTransferVerification {
  confirmed: boolean;
  reverted: boolean;
  timedOut: boolean;
  exactLogMatch: boolean;
  blockNumber: bigint | null;
  gasUsed: bigint | null;
  postBalances: WalletBalances | null;
}

/**
 * Waits for a BSC Mainnet BEP-20 USDT transfer receipt via viem, confirms `status === 'success'`,
 * verifies the ERC-20 `Transfer(from → to, expectedAmountWei)` event log, and reads updated
 * source wallet USDT & BNB balances.
 */
export async function verifyUsdtTransferOnChain(params: {
  txHash: Hex;
  from: Address;
  to: Address;
  expectedAmountWei: bigint;
  timeoutMs?: number;
}): Promise<UsdtTransferVerification> {
  const timeoutMs = params.timeoutMs ?? 90_000;
  const fromLower = params.from.toLowerCase();
  const toLower = params.to.toLowerCase();
  const usdtLower = CONTRACTS.USDT.toLowerCase();

  try {
    const receipt = await bscClient.waitForTransactionReceipt({
      hash: params.txHash,
      confirmations: 1,
      pollingInterval: 2_000,
      timeout: timeoutMs,
    });

    const postBalances = await readWalletBalances(params.from).catch(() => null);

    if (receipt.status !== 'success') {
      return {
        confirmed: false,
        reverted: true,
        timedOut: false,
        exactLogMatch: false,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed,
        postBalances,
      };
    }

    let matchedWei = 0n;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== usdtLower) continue;
      try {
        const decoded = decodeEventLog({
          abi: erc20Abi,
          data: log.data,
          topics: log.topics,
        });
        if (decoded.eventName === 'Transfer') {
          const logFrom = String(decoded.args.from).toLowerCase();
          const logTo = String(decoded.args.to).toLowerCase();
          if (logFrom === fromLower && logTo === toLower) {
            matchedWei += decoded.args.value;
          }
        }
      } catch {
        // ignore non-Transfer logs
      }
    }

    const exactLogMatch = matchedWei === params.expectedAmountWei;

    logger.info(
      {
        txHash: params.txHash,
        from: params.from,
        to: params.to,
        expectedWei: params.expectedAmountWei.toString(),
        matchedWei: matchedWei.toString(),
        exactLogMatch,
        blockNumber: receipt.blockNumber.toString(),
      },
      'Verified BEP-20 USDT auto-transfer TX on BSC Mainnet',
    );

    return {
      confirmed: true,
      reverted: false,
      timedOut: false,
      exactLogMatch,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
      postBalances,
    };
  } catch (err) {
    logger.warn(
      { txHash: params.txHash, err: (err as Error).message },
      'verifyUsdtTransferOnChain timed out waiting for receipt',
    );
    const postBalances = await readWalletBalances(params.from).catch(() => null);
    return {
      confirmed: false,
      reverted: false,
      timedOut: true,
      exactLogMatch: false,
      blockNumber: null,
      gasUsed: null,
      postBalances,
    };
  }
}
