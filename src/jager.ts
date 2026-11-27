import { isAddress, isHex, type Address, type Hex } from 'viem';
import { config, CONTRACTS } from './config';
import { normalizeEvmAddress } from './bsc';
import { logger } from './logger';

export interface UnsignedClaimTx {
  to: Address;
  data: Hex;
  value: bigint;
}

export interface AmbassadorProfileMeta {
  isSuperAmbassador: boolean;
  cardNumber: number | null;
  qualifiedCount: number | null;
  roundUsdt: number | null;
  roundDone: number | null;
}

export interface AmbassadorRewardsStatus {
  ok: boolean;
  httpStatus?: number;
  rateLimited?: boolean;
  error?: string;
  pendingUsdt: number;
  paidUsdt: number;
  holdingUsdt: number;
  rewardsPaused: boolean;
  payoutsPausedReason: string | null;
  payerAddress: Address;
  agentIdFromApi: string | null;
  ambassadorMeta: AmbassadorProfileMeta | null;
  recentPayout: { hash: Hex; amountUsdt: string; at: number } | null;
  unsignedTx: UnsignedClaimTx | null;
}

export type AmbassadorClaimApiResult =
  | {
      kind: 'API_CLAIMED';
      txHash: Hex;
      paidUsdt: string;
    }
  | {
      kind: 'UNSIGNED_TX';
      tx: UnsignedClaimTx;
      expectedUsdt?: string;
    }
  | {
      kind: 'NO_REWARD_OR_NO_FUND';
      code: 'NOTHING_PENDING' | 'NO_AVAILABLE_FUND' | 'REWARDS_PAUSED' | 'NOT_STARTED';
      reason: string;
    }
  | {
      kind: 'RETRYABLE';
      code: 'TOO_SOON' | 'BUSY_OR_PENDING' | 'NETWORK_ERROR' | 'RATE_LIMITED';
      reason: string;
      rateLimited: boolean;
    }
  | {
      kind: 'FAILED';
      code: string;
      reason: string;
    };

function toPositiveNumber(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function toNonNegativeNumber(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function extractUnsignedTx(raw: Record<string, unknown>): UnsignedClaimTx | null {
  const candidates: Array<Record<string, unknown>> = [raw];
  for (const key of ['tx', 'claimTx', 'transaction', 'calldataTx', 'data']) {
    const sub = raw[key];
    if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
      candidates.push(sub as Record<string, unknown>);
    }
  }

  for (const obj of candidates) {
    const toRaw = obj.to ?? obj.contract ?? obj.target;
    const dataRaw = obj.data ?? obj.inputData ?? obj.calldata;
    if (
      typeof toRaw === 'string' &&
      isAddress(toRaw, { strict: false }) &&
      typeof dataRaw === 'string' &&
      isHex(dataRaw) &&
      dataRaw.length >= 10
    ) {
      let value = 0n;
      try {
        if (obj.value != null && String(obj.value).trim() !== '') {
          value = BigInt(String(obj.value));
        }
      } catch {
        value = 0n;
      }
      return {
        to: normalizeEvmAddress(toRaw, 'jager.unsignedTx.to'),
        data: dataRaw,
        value,
      };
    }
  }
  return null;
}

async function fetchAgentStatusSupplemental(wallet: Address): Promise<{
  agentId: string | null;
  pendingUsdt: number;
  paidUsdt: number;
  payoutsPausedReason: string | null;
  ambassadorMeta: AmbassadorProfileMeta | null;
} | null> {
  try {
    const url = `${config.JAGER_API_BASE_URL}/api/agent/status?address=${encodeURIComponent(wallet)}&_t=${Date.now()}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache, no-store',
        Pragma: 'no-cache',
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;

    const raw = (await res.json()) as Record<string, unknown>;
    const invite =
      raw.invite && typeof raw.invite === 'object'
        ? (raw.invite as Record<string, unknown>)
        : {};
    const ambassador =
      raw.ambassador && typeof raw.ambassador === 'object'
        ? (raw.ambassador as Record<string, unknown>)
        : {};
    const round =
      ambassador.round && typeof ambassador.round === 'object'
        ? (ambassador.round as Record<string, unknown>)
        : {};

    const agentId =
      typeof raw.agentId === 'string' && raw.agentId.trim().length > 0 ? raw.agentId.trim() : null;

    const pendingUsdt = Math.max(
      toPositiveNumber(invite.pendingUsdt),
      toPositiveNumber(invite.pending),
      toPositiveNumber(ambassador.pendingUsdt),
      toPositiveNumber(ambassador.pending),
      toPositiveNumber(raw.pendingUsdt),
    );

    const paidUsdt = Math.max(
      toNonNegativeNumber(invite.paidUsdt),
      toNonNegativeNumber(invite.paid),
      toNonNegativeNumber(ambassador.paidUsdt),
      toNonNegativeNumber(ambassador.paid),
    );

    const payoutsPausedReason =
      typeof invite.payoutsPaused === 'string' && invite.payoutsPaused.trim().length > 0
        ? invite.payoutsPaused.trim()
        : null;

    const ambassadorMeta: AmbassadorProfileMeta = {
      isSuperAmbassador: ambassador.ambassador === true,
      cardNumber: Number.isFinite(Number(ambassador.card)) ? Number(ambassador.card) : null,
      qualifiedCount: Number.isFinite(Number(ambassador.count)) ? Number(ambassador.count) : null,
      roundUsdt: Number.isFinite(Number(round.usdt)) ? Number(round.usdt) : null,
      roundDone: Number.isFinite(Number(round.done)) ? Number(round.done) : null,
    };

    return { agentId, pendingUsdt, paidUsdt, payoutsPausedReason, ambassadorMeta };
  } catch (err) {
    logger.debug({ err: (err as Error).message }, 'fetchAgentStatusSupplemental failed (non-fatal)');
    return null;
  }
}

/**
 * Fetches live claimable Ambassador / Referral reward status from https://jager.live
 * (`/api/invite-rewards` + `/api/agent/status`, never cached).
 */
export async function fetchAmbassadorRewardsStatus(
  rawWalletAddress: string,
): Promise<AmbassadorRewardsStatus> {
  const wallet = normalizeEvmAddress(rawWalletAddress, 'fetchAmbassadorRewardsStatus.wallet');
  const walletLower = wallet.toLowerCase();
  const inviteUrl = `${config.JAGER_API_BASE_URL}/api/invite-rewards?address=${encodeURIComponent(wallet)}&_t=${Date.now()}`;

  try {
    const [inviteRes, supplemental] = await Promise.all([
      fetch(inviteUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache, no-store',
          Pragma: 'no-cache',
        },
        signal: AbortSignal.timeout(15_000),
      }),
      fetchAgentStatusSupplemental(wallet),
    ]);

    if (!inviteRes.ok) {
      const rateLimited = inviteRes.status === 429;
      return {
        ok: false,
        httpStatus: inviteRes.status,
        rateLimited,
        error: rateLimited
          ? 'HTTP 429 rate-limited by jager.live'
          : `HTTP ${inviteRes.status} from jager.live /api/invite-rewards`,
        pendingUsdt: supplemental?.pendingUsdt ?? 0,
        paidUsdt: supplemental?.paidUsdt ?? 0,
        holdingUsdt: 0,
        rewardsPaused: false,
        payoutsPausedReason: supplemental?.payoutsPausedReason ?? null,
        payerAddress: CONTRACTS.JAGER_PAYER,
        agentIdFromApi: supplemental?.agentId ?? null,
        ambassadorMeta: supplemental?.ambassadorMeta ?? null,
        recentPayout: null,
        unsignedTx: null,
      };
    }

    const raw = (await inviteRes.json()) as Record<string, unknown>;
    const you =
      raw.you && typeof raw.you === 'object' ? (raw.you as Record<string, unknown>) : {};
    const ambassador =
      raw.ambassador && typeof raw.ambassador === 'object'
        ? (raw.ambassador as Record<string, unknown>)
        : {};

    const payerAddress =
      typeof raw.payer === 'string' && isAddress(raw.payer, { strict: false })
        ? normalizeEvmAddress(raw.payer, 'jager.payer')
        : CONTRACTS.JAGER_PAYER;

    let recentPayout: { hash: Hex; amountUsdt: string; at: number } | null = null;
    if (Array.isArray(raw.recent)) {
      for (const item of raw.recent as Array<Record<string, unknown>>) {
        const to = typeof item?.to === 'string' ? item.to.toLowerCase() : '';
        const hash = typeof item?.hash === 'string' ? item.hash : '';
        const at = Number(item?.at ?? 0);
        if (to === walletLower && /^0x[0-9a-fA-F]{64}$/.test(hash)) {
          if (!recentPayout || at >= recentPayout.at) {
            recentPayout = {
              hash: hash as Hex,
              amountUsdt: item.n != null ? String(item.n) : '0',
              at: Number.isFinite(at) ? at : 0,
            };
          }
        }
      }
    }

    const pendingUsdt = Math.max(
      toPositiveNumber(you.pending),
      toPositiveNumber(you.pendingUsdt),
      toPositiveNumber(you.claimable),
      toPositiveNumber(ambassador.pending),
      toPositiveNumber(ambassador.pendingUsdt),
      toPositiveNumber(raw.pendingUsdt),
      toPositiveNumber(raw.claimableUsdt),
      supplemental?.pendingUsdt ?? 0,
    );

    const paidUsdt = Math.max(
      toNonNegativeNumber(you.paid),
      toNonNegativeNumber(you.paidUsdt),
      toNonNegativeNumber(ambassador.paid),
      toNonNegativeNumber(ambassador.paidUsdt),
      supplemental?.paidUsdt ?? 0,
    );

    const holdingUsdt = toNonNegativeNumber(you.holding);

    const payoutsPausedReason =
      (typeof raw.paused === 'string' && raw.paused.trim().length > 0 ? raw.paused.trim() : null) ??
      supplemental?.payoutsPausedReason ??
      null;

    const rewardsPaused =
      raw.rewardsPaused === true || raw.paused === true || payoutsPausedReason !== null;

    return {
      ok: true,
      httpStatus: inviteRes.status,
      pendingUsdt,
      paidUsdt,
      holdingUsdt,
      rewardsPaused,
      payoutsPausedReason,
      payerAddress,
      agentIdFromApi: supplemental?.agentId ?? null,
      ambassadorMeta: supplemental?.ambassadorMeta ?? null,
      recentPayout,
      unsignedTx: extractUnsignedTx(raw),
    };
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    logger.warn({ err: msg }, 'fetchAmbassadorRewardsStatus request error');
    return {
      ok: false,
      error: msg,
      pendingUsdt: 0,
      paidUsdt: 0,
      holdingUsdt: 0,
      rewardsPaused: false,
      payoutsPausedReason: null,
      payerAddress: CONTRACTS.JAGER_PAYER,
      agentIdFromApi: null,
      ambassadorMeta: null,
      recentPayout: null,
      unsignedTx: null,
    };
  }
}

/**
 * Triggers claim on `POST https://jager.live/api/invite-rewards` (`{"address":"<wallet>"}`).
 * Handles all official jager.live response shapes & reasons (`ok/paid/hash`, `nothing`,
 * `too-soon`, `busy`, `pending`, `network`, `paused`, `not-started`, insufficient payer funds,
 * or unsigned on-chain TX payloads).
 */
export async function requestAmbassadorRewardClaim(
  rawWalletAddress: string,
): Promise<AmbassadorClaimApiResult> {
  const wallet = normalizeEvmAddress(rawWalletAddress, 'requestAmbassadorRewardClaim.wallet');
  const url = `${config.JAGER_API_BASE_URL}/api/invite-rewards`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ address: wallet }),
      signal: AbortSignal.timeout(30_000),
    });

    const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    logger.info({ wallet, status: res.status, raw }, 'jager.live ambassador/invite claim response');

    if (raw.ok === true && typeof raw.hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(raw.hash)) {
      return {
        kind: 'API_CLAIMED',
        txHash: raw.hash as Hex,
        paidUsdt: raw.paid != null ? String(raw.paid) : '0',
      };
    }

    const unsignedTx = extractUnsignedTx(raw);
    if (unsignedTx) {
      return {
        kind: 'UNSIGNED_TX',
        tx: unsignedTx,
        expectedUsdt: raw.amount != null ? String(raw.amount) : undefined,
      };
    }

    const reason = String(raw.reason ?? raw.error ?? raw.message ?? `HTTP ${res.status}`).trim();

    if (/^(nothing|zero)$/i.test(reason) || /no.?pending|no.?reward|already.?claimed/i.test(reason)) {
      return {
        kind: 'NO_REWARD_OR_NO_FUND',
        code: 'NOTHING_PENDING',
        reason: `0 claimable reward (${reason})`,
      };
    }

    if (/no.?fund|insufficient.*(usdt|fund|balance|payer)|low.?balance|empty.?pool|dry/i.test(reason)) {
      return {
        kind: 'NO_REWARD_OR_NO_FUND',
        code: 'NO_AVAILABLE_FUND',
        reason: `No available payout fund on jager.live (${reason})`,
      };
    }

    if (/^paused$/i.test(reason) || /payouts?.paused/i.test(reason)) {
      return {
        kind: 'NO_REWARD_OR_NO_FUND',
        code: 'REWARDS_PAUSED',
        reason: `Payouts temporarily paused on jager.live (${reason})`,
      };
    }

    if (/^not-started$/i.test(reason)) {
      return {
        kind: 'NO_REWARD_OR_NO_FUND',
        code: 'NOT_STARTED',
        reason: 'Reward payouts not started yet (not-started)',
      };
    }

    if (res.status === 429 || /too-soon|rate.?limit|429/i.test(reason)) {
      return {
        kind: 'RETRYABLE',
        code: /too-soon/i.test(reason) ? 'TOO_SOON' : 'RATE_LIMITED',
        reason: `Claim cooldown / rate-limit (${reason})`,
        rateLimited: true,
      };
    }

    if (/busy|pending/i.test(reason)) {
      return {
        kind: 'RETRYABLE',
        code: 'BUSY_OR_PENDING',
        reason: `Payer busy or previous payout still pending (${reason})`,
        rateLimited: false,
      };
    }

    if (/network|timeout|502|503|504/i.test(reason)) {
      return {
        kind: 'RETRYABLE',
        code: 'NETWORK_ERROR',
        reason: `jager.live / BSC network error (${reason})`,
        rateLimited: false,
      };
    }

    return {
      kind: 'FAILED',
      code: `API_HTTP_${res.status}`,
      reason: `jager.live claim error (HTTP ${res.status}): ${reason}`,
    };
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    return {
      kind: 'RETRYABLE',
      code: /429|rate.?limit/i.test(msg) ? 'RATE_LIMITED' : 'NETWORK_ERROR',
      reason: `Request error calling jager.live: ${msg}`,
      rateLimited: /429|rate.?limit/i.test(msg),
    };
  }
}
