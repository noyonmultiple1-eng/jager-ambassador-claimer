import * as fs from 'fs';
import * as path from 'path';
import { Pool, type PoolConfig } from 'pg';
import { formatUnits, getAddress, isAddress, parseUnits, type Address } from 'viem';
import {
  config,
  normalizeIntervalMinutes,
  type ClaimIntervalMinutes,
} from './config';
import { logger } from './logger';

// Dedicated isolated table names — never collide with any other bot's tables.
const STATE_TABLE = 'ambassador_claimer_state';
const LOGS_TABLE = 'ambassador_claim_logs';
const TRANSFER_LOGS_TABLE = 'ambassador_transfer_logs';

export interface ClaimLogEntry {
  id?: number;
  walletAddress: string;
  agentId: string | null;
  amountUsdt: string;
  txHash: string | null;
  claimMode: 'API' | 'ONCHAIN_BAW';
  verifiedOnChain: boolean;
  usdtBalanceAfter: string | null;
  bnbBalanceAfter: string | null;
  notes: string | null;
  createdAt: string;
}

export interface TransferLogEntry {
  id?: number;
  fromWallet: string;
  toWallet: string;
  amountUsdt: string;
  txHash: string | null;
  status: 'TRANSFERRED' | 'FAILED';
  triggerMode: 'AUTO_POST_CLAIM' | 'MANUAL_TEST';
  verifiedOnChain: boolean;
  usdtBalanceAfter: string | null;
  bnbBalanceAfter: string | null;
  errorCode: string | null;
  notes: string | null;
  createdAt: string;
}

export interface AutoTransferSettings {
  autoTransferEnabled: boolean;
  secondaryWalletAddress: Address | null;
  transferAmountUsdt: string;
}

export interface PersistedState {
  autoClaimEnabled: boolean;
  claimIntervalMinutes: ClaimIntervalMinutes;
  autoTransferEnabled: boolean;
  secondaryWalletAddress: Address | null;
  transferAmountUsdt: string;
  pairedWalletAddress: string | null;
  pairedAgentId: string | null;
  bawSessionBundle: string | null;
  totalClaimedUsdt: string;
  totalClaimsCount: number;
  lastClaimAt: string | null;
  lastClaimTxHash: string | null;
  lastClaimAmountUsdt: string | null;
  totalTransferredUsdt: string;
  totalTransfersCount: number;
  lastTransferAt: string | null;
  lastTransferTxHash: string | null;
  lastTransferAmountUsdt: string | null;
  recentLogs: ClaimLogEntry[];
  recentTransferLogs: TransferLogEntry[];
}

const DEFAULT_STATE: PersistedState = {
  autoClaimEnabled: false,
  claimIntervalMinutes: config.DEFAULT_CLAIM_INTERVAL_MINUTES,
  autoTransferEnabled: config.DEFAULT_AUTO_TRANSFER_ENABLED,
  secondaryWalletAddress: config.DEFAULT_SECONDARY_WALLET_ADDRESS,
  transferAmountUsdt: config.DEFAULT_TRANSFER_AMOUNT_USDT,
  pairedWalletAddress: null,
  pairedAgentId: null,
  bawSessionBundle: null,
  totalClaimedUsdt: '0.0000',
  totalClaimsCount: 0,
  lastClaimAt: null,
  lastClaimTxHash: null,
  lastClaimAmountUsdt: null,
  totalTransferredUsdt: '0.0000',
  totalTransfersCount: 0,
  lastTransferAt: null,
  lastTransferTxHash: null,
  lastTransferAmountUsdt: null,
  recentLogs: [],
  recentTransferLogs: [],
};

let pool: Pool | null = null;
let dbConnected = false;
let stateCache: PersistedState = { ...DEFAULT_STATE };

function getLocalStatePath(): string {
  return path.join(config.AMBASSADOR_DATA_DIR, 'state.json');
}

function buildPoolConfig(connectionString: string): PoolConfig {
  let useSsl = false;
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname.toLowerCase();
    const sslMode = (parsed.searchParams.get('sslmode') ?? process.env.PGSSLMODE ?? '').toLowerCase();
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    if (sslMode !== 'disable' && !isLocal) {
      useSsl = true;
    }
  } catch {
    // Let pg parse non-URL connection strings directly
  }

  return {
    connectionString,
    connectionTimeoutMillis: 10_000,
    ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  };
}

function normalizeOptionalAddress(raw: string | null | undefined): Address | null {
  const trimmed = raw?.trim();
  if (!trimmed || !isAddress(trimmed, { strict: false })) return null;
  return getAddress(trimmed.toLowerCase() as Address);
}

function readLocalStateFile(): Partial<PersistedState> | null {
  try {
    const filePath = getLocalStatePath();
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'Failed to read local fallback state file');
    return null;
  }
}

function writeLocalStateFile(): void {
  try {
    fs.mkdirSync(config.AMBASSADOR_DATA_DIR, { recursive: true });
    const filePath = getLocalStatePath();
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(stateCache, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'Failed to persist local fallback state file');
  }
}

async function upsertDbKey(key: string, value: string): Promise<boolean> {
  if (!pool) return false;
  try {
    await pool.query(
      `INSERT INTO ${STATE_TABLE} (key, value, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value,
             updated_at = now()`,
      [key, value],
    );
    dbConnected = true;
    return true;
  } catch (err) {
    dbConnected = false;
    logger.warn({ key, err: (err as Error).message }, 'DB key upsert failed (preserved in local fallback)');
    return false;
  }
}

/**
 * Exact BigInt/string parser for configured USDT transfer amounts (zero float drift).
 * Accepts inputs like `"2"`, `"4"`, `"2.5"`, `"$3.25"`, `"1.5 USDT"`.
 */
export function parseAndFormatTransferAmountUsdt(
  rawAmount: string,
): { ok: true; amount: string; amountWei: bigint } | { ok: false; error: string } {
  const cleaned = rawAmount
    .trim()
    .replace(/^\$\s*/, '')
    .replace(/\s*usdt$/i, '')
    .trim();

  if (!/^\d+(?:\.\d{1,6})?$/.test(cleaned)) {
    return {
      ok: false,
      error: 'Invalid USDT amount format. Enter a positive number up to 6 decimals (e.g. 2, 4, 2.5, 0.5).',
    };
  }

  const [rawInt, rawFrac = ''] = cleaned.split('.');
  const cleanInt = rawInt.replace(/^0+(?=\d)/, '') || '0';
  const trimmedFrac = rawFrac.replace(/0+$/, '');
  const paddedFrac = trimmedFrac.length >= 4 ? trimmedFrac : trimmedFrac.padEnd(4, '0');
  const formatted = `${cleanInt}.${paddedFrac}`;

  let amountWei: bigint;
  try {
    amountWei = parseUnits(formatted, 18);
  } catch {
    return { ok: false, error: 'Could not parse USDT amount cleanly.' };
  }

  const maxWei = parseUnits('100000', 18);
  if (amountWei <= 0n || amountWei > maxWei) {
    return { ok: false, error: 'Transfer amount must be greater than 0 and at most 100,000 USDT.' };
  }

  return { ok: true, amount: formatted, amountWei };
}

export function addDecimalUsdtStrings(a: string, b: string): string {
  const safeParse = (v: string): bigint => {
    const cleaned = v.trim();
    if (!/^\d+(\.\d+)?$/.test(cleaned)) return 0n;
    const [whole, frac = ''] = cleaned.split('.');
    const truncated = frac.length > 18 ? `${whole}.${frac.slice(0, 18)}` : cleaned;
    return parseUnits(truncated, 18);
  };
  const sum = safeParse(a) + safeParse(b);
  const formatted = Number(formatUnits(sum, 18));
  return Number.isFinite(formatted) ? formatted.toFixed(4) : '0.0000';
}

export function isDatabaseConnected(): boolean {
  return dbConnected;
}

export function getStorageBackendLabel(): string {
  if (pool && dbConnected) return 'PostgreSQL + Local Fallback';
  if (pool && !dbConnected) return 'Local JSON Fallback (DB reconnecting)';
  return 'Local JSON Storage';
}

export function getStateSnapshot(): PersistedState {
  return {
    ...stateCache,
    recentLogs: [...stateCache.recentLogs],
    recentTransferLogs: [...stateCache.recentTransferLogs],
  };
}

export async function initStorage(): Promise<void> {
  // 1. Load local fallback state first
  const local = readLocalStateFile();
  if (local) {
    const parsedAmt = local.transferAmountUsdt
      ? parseAndFormatTransferAmountUsdt(local.transferAmountUsdt)
      : null;
    stateCache = {
      ...DEFAULT_STATE,
      ...local,
      claimIntervalMinutes: normalizeIntervalMinutes(
        local.claimIntervalMinutes,
        config.DEFAULT_CLAIM_INTERVAL_MINUTES,
      ),
      secondaryWalletAddress: normalizeOptionalAddress(local.secondaryWalletAddress),
      transferAmountUsdt: parsedAmt?.ok ? parsedAmt.amount : DEFAULT_STATE.transferAmountUsdt,
      recentLogs: Array.isArray(local.recentLogs) ? local.recentLogs.slice(0, 25) : [],
      recentTransferLogs: Array.isArray(local.recentTransferLogs)
        ? local.recentTransferLogs.slice(0, 25)
        : [],
    };
  }

  // 2. If PostgreSQL is configured, initialize isolated tables and hydrate from DB
  if (config.DATABASE_URL) {
    pool = new Pool(buildPoolConfig(config.DATABASE_URL));
    pool.on('error', (err) => {
      dbConnected = false;
      logger.error({ err: err.message }, 'Unexpected PostgreSQL pool error');
    });

    try {
      const client = await pool.connect();
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (
            key        TEXT PRIMARY KEY,
            value      TEXT NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${LOGS_TABLE} (
            id                 BIGSERIAL PRIMARY KEY,
            wallet_address     TEXT NOT NULL,
            agent_id           TEXT,
            amount_usdt        TEXT NOT NULL,
            tx_hash            TEXT,
            claim_mode         TEXT NOT NULL,
            verified_on_chain  BOOLEAN NOT NULL DEFAULT FALSE,
            usdt_balance_after TEXT,
            bnb_balance_after  TEXT,
            notes              TEXT,
            created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        await client.query(`
          CREATE TABLE IF NOT EXISTS ${TRANSFER_LOGS_TABLE} (
            id                 BIGSERIAL PRIMARY KEY,
            from_wallet        TEXT NOT NULL,
            to_wallet          TEXT NOT NULL,
            amount_usdt        TEXT NOT NULL,
            tx_hash            TEXT,
            status             TEXT NOT NULL,
            trigger_mode       TEXT NOT NULL,
            verified_on_chain  BOOLEAN NOT NULL DEFAULT FALSE,
            usdt_balance_after TEXT,
            bnb_balance_after  TEXT,
            error_code         TEXT,
            notes              TEXT,
            created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        await client.query(
          `CREATE INDEX IF NOT EXISTS idx_ambassador_claim_logs_created ON ${LOGS_TABLE} (created_at DESC)`,
        );
        await client.query(
          `CREATE INDEX IF NOT EXISTS idx_ambassador_transfer_logs_created ON ${TRANSFER_LOGS_TABLE} (created_at DESC)`,
        );

        const kvRes = await client.query<{ key: string; value: string }>(
          `SELECT key, value FROM ${STATE_TABLE}`,
        );
        const kv = new Map(kvRes.rows.map((r) => [r.key, r.value]));

        if (kv.has('auto_claim_enabled')) {
          stateCache.autoClaimEnabled = kv.get('auto_claim_enabled') === 'true';
        }
        if (kv.has('claim_interval_minutes')) {
          stateCache.claimIntervalMinutes = normalizeIntervalMinutes(
            kv.get('claim_interval_minutes'),
            config.DEFAULT_CLAIM_INTERVAL_MINUTES,
          );
        }
        if (kv.has('auto_transfer_enabled')) {
          stateCache.autoTransferEnabled = kv.get('auto_transfer_enabled') === 'true';
        }
        if (kv.has('secondary_wallet_address')) {
          stateCache.secondaryWalletAddress = normalizeOptionalAddress(
            kv.get('secondary_wallet_address'),
          );
        }
        if (kv.has('transfer_amount_usdt')) {
          const val = kv.get('transfer_amount_usdt') ?? '';
          const parsed = parseAndFormatTransferAmountUsdt(val);
          stateCache.transferAmountUsdt = parsed.ok ? parsed.amount : '0.0000';
        }
        if (kv.has('paired_wallet_address')) {
          stateCache.pairedWalletAddress = kv.get('paired_wallet_address') || null;
        }
        if (kv.has('paired_agent_id')) {
          stateCache.pairedAgentId = kv.get('paired_agent_id') || null;
        }
        if (kv.has('baw_session_bundle')) {
          const bundle = kv.get('baw_session_bundle')?.trim();
          stateCache.bawSessionBundle = bundle && bundle.length > 0 ? bundle : null;
        }
        if (kv.has('total_claimed_usdt')) {
          stateCache.totalClaimedUsdt = kv.get('total_claimed_usdt') || '0.0000';
        }
        if (kv.has('total_claims_count')) {
          const n = Number(kv.get('total_claims_count'));
          stateCache.totalClaimsCount = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
        }
        if (kv.has('last_claim_at')) {
          stateCache.lastClaimAt = kv.get('last_claim_at') || null;
        }
        if (kv.has('last_claim_tx_hash')) {
          stateCache.lastClaimTxHash = kv.get('last_claim_tx_hash') || null;
        }
        if (kv.has('last_claim_amount_usdt')) {
          stateCache.lastClaimAmountUsdt = kv.get('last_claim_amount_usdt') || null;
        }
        if (kv.has('total_transferred_usdt')) {
          stateCache.totalTransferredUsdt = kv.get('total_transferred_usdt') || '0.0000';
        }
        if (kv.has('total_transfers_count')) {
          const n = Number(kv.get('total_transfers_count'));
          stateCache.totalTransfersCount = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
        }
        if (kv.has('last_transfer_at')) {
          stateCache.lastTransferAt = kv.get('last_transfer_at') || null;
        }
        if (kv.has('last_transfer_tx_hash')) {
          stateCache.lastTransferTxHash = kv.get('last_transfer_tx_hash') || null;
        }
        if (kv.has('last_transfer_amount_usdt')) {
          stateCache.lastTransferAmountUsdt = kv.get('last_transfer_amount_usdt') || null;
        }

        const [logsRes, transferRes] = await Promise.all([
          client.query<{
            id: number;
            wallet_address: string;
            agent_id: string | null;
            amount_usdt: string;
            tx_hash: string | null;
            claim_mode: 'API' | 'ONCHAIN_BAW';
            verified_on_chain: boolean;
            usdt_balance_after: string | null;
            bnb_balance_after: string | null;
            notes: string | null;
            created_at: Date;
          }>(
            `SELECT id, wallet_address, agent_id, amount_usdt, tx_hash, claim_mode,
                    verified_on_chain, usdt_balance_after, bnb_balance_after, notes, created_at
             FROM ${LOGS_TABLE}
             ORDER BY created_at DESC
             LIMIT 25`,
          ),
          client.query<{
            id: number;
            from_wallet: string;
            to_wallet: string;
            amount_usdt: string;
            tx_hash: string | null;
            status: 'TRANSFERRED' | 'FAILED';
            trigger_mode: 'AUTO_POST_CLAIM' | 'MANUAL_TEST';
            verified_on_chain: boolean;
            usdt_balance_after: string | null;
            bnb_balance_after: string | null;
            error_code: string | null;
            notes: string | null;
            created_at: Date;
          }>(
            `SELECT id, from_wallet, to_wallet, amount_usdt, tx_hash, status, trigger_mode,
                    verified_on_chain, usdt_balance_after, bnb_balance_after, error_code, notes, created_at
             FROM ${TRANSFER_LOGS_TABLE}
             ORDER BY created_at DESC
             LIMIT 25`,
          ),
        ]);

        stateCache.recentLogs = logsRes.rows.map((r) => ({
          id: Number(r.id),
          walletAddress: r.wallet_address,
          agentId: r.agent_id,
          amountUsdt: r.amount_usdt,
          txHash: r.tx_hash,
          claimMode: r.claim_mode,
          verifiedOnChain: r.verified_on_chain,
          usdtBalanceAfter: r.usdt_balance_after,
          bnbBalanceAfter: r.bnb_balance_after,
          notes: r.notes,
          createdAt: r.created_at.toISOString(),
        }));

        stateCache.recentTransferLogs = transferRes.rows.map((r) => ({
          id: Number(r.id),
          fromWallet: r.from_wallet,
          toWallet: r.to_wallet,
          amountUsdt: r.amount_usdt,
          txHash: r.tx_hash,
          status: r.status,
          triggerMode: r.trigger_mode,
          verifiedOnChain: r.verified_on_chain,
          usdtBalanceAfter: r.usdt_balance_after,
          bnbBalanceAfter: r.bnb_balance_after,
          errorCode: r.error_code,
          notes: r.notes,
          createdAt: r.created_at.toISOString(),
        }));

        dbConnected = true;
        writeLocalStateFile();
        logger.info(
          {
            autoClaimEnabled: stateCache.autoClaimEnabled,
            claimIntervalMinutes: stateCache.claimIntervalMinutes,
            autoTransferEnabled: stateCache.autoTransferEnabled,
            secondaryWalletAddress: stateCache.secondaryWalletAddress,
            transferAmountUsdt: stateCache.transferAmountUsdt,
            pairedWalletAddress: stateCache.pairedWalletAddress,
            hasSessionBundle: Boolean(stateCache.bawSessionBundle),
          },
          'Isolated ambassador storage initialized (PostgreSQL + local fallback)',
        );
      } finally {
        client.release();
      }
    } catch (err) {
      dbConnected = false;
      logger.warn(
        { err: (err as Error).message },
        'PostgreSQL unavailable at startup — running with local JSON fallback storage',
      );
    }
  } else {
    writeLocalStateFile();
    logger.info(
      {
        dataDir: config.AMBASSADOR_DATA_DIR,
        autoClaimEnabled: stateCache.autoClaimEnabled,
        claimIntervalMinutes: stateCache.claimIntervalMinutes,
        autoTransferEnabled: stateCache.autoTransferEnabled,
        secondaryWalletAddress: stateCache.secondaryWalletAddress,
        transferAmountUsdt: stateCache.transferAmountUsdt,
      },
      'Isolated ambassador storage initialized (local JSON mode)',
    );
  }
}

export async function setAutoClaimEnabled(enabled: boolean): Promise<boolean> {
  stateCache.autoClaimEnabled = enabled;
  writeLocalStateFile();
  return upsertDbKey('auto_claim_enabled', enabled ? 'true' : 'false');
}

export function isAutoClaimEnabled(): boolean {
  return stateCache.autoClaimEnabled;
}

export function getClaimIntervalMinutes(): ClaimIntervalMinutes {
  return stateCache.claimIntervalMinutes;
}

export async function setClaimIntervalMinutes(minutes: ClaimIntervalMinutes): Promise<boolean> {
  const clean = normalizeIntervalMinutes(minutes, 1);
  stateCache.claimIntervalMinutes = clean;
  writeLocalStateFile();
  return upsertDbKey('claim_interval_minutes', String(clean));
}

export function getAutoTransferSettings(): AutoTransferSettings {
  return {
    autoTransferEnabled: stateCache.autoTransferEnabled,
    secondaryWalletAddress: stateCache.secondaryWalletAddress,
    transferAmountUsdt: stateCache.transferAmountUsdt,
  };
}

export async function setAutoTransferEnabled(enabled: boolean): Promise<boolean> {
  stateCache.autoTransferEnabled = enabled;
  writeLocalStateFile();
  return upsertDbKey('auto_transfer_enabled', enabled ? 'true' : 'false');
}

export async function setSecondaryWalletAddress(
  rawAddress: string | null,
): Promise<{ ok: true; address: Address | null } | { ok: false; error: string }> {
  if (rawAddress === null || rawAddress.trim() === '') {
    stateCache.secondaryWalletAddress = null;
    writeLocalStateFile();
    await upsertDbKey('secondary_wallet_address', '');
    return { ok: true, address: null };
  }

  const trimmed = rawAddress.trim();
  if (!isAddress(trimmed, { strict: false })) {
    return {
      ok: false,
      error: 'Invalid BEP-20 / EVM wallet address. Must be a valid 0x... 42-character hex address.',
    };
  }
  const normalized = getAddress(trimmed.toLowerCase() as Address);
  if (normalized === '0x0000000000000000000000000000000000000000') {
    return { ok: false, error: 'Secondary wallet cannot be the zero address.' };
  }

  stateCache.secondaryWalletAddress = normalized;
  writeLocalStateFile();
  await upsertDbKey('secondary_wallet_address', normalized);
  return { ok: true, address: normalized };
}

export async function setTransferAmountUsdt(
  rawAmount: string,
): Promise<{ ok: true; amount: string } | { ok: false; error: string }> {
  const parsed = parseAndFormatTransferAmountUsdt(rawAmount);
  if (!parsed.ok) return parsed;

  stateCache.transferAmountUsdt = parsed.amount;
  writeLocalStateFile();
  await upsertDbKey('transfer_amount_usdt', parsed.amount);
  return { ok: true, amount: parsed.amount };
}

export async function savePairedWalletInfo(
  walletAddress: string | null,
  agentId: string | null,
): Promise<void> {
  stateCache.pairedWalletAddress = walletAddress;
  stateCache.pairedAgentId = agentId;
  writeLocalStateFile();
  await Promise.all([
    upsertDbKey('paired_wallet_address', walletAddress ?? ''),
    upsertDbKey('paired_agent_id', agentId ?? ''),
  ]);
}

export async function saveBawSessionBundle(bundleJson: string | null): Promise<boolean> {
  stateCache.bawSessionBundle =
    bundleJson && bundleJson.trim().length > 0 ? bundleJson.trim() : null;
  writeLocalStateFile();
  return upsertDbKey('baw_session_bundle', stateCache.bawSessionBundle ?? '');
}

export async function loadBawSessionBundle(): Promise<string | null> {
  if (pool) {
    try {
      const { rows } = await pool.query<{ value: string }>(
        `SELECT value FROM ${STATE_TABLE} WHERE key = 'baw_session_bundle' LIMIT 1`,
      );
      dbConnected = true;
      const val = rows[0]?.value?.trim();
      if (val && val.length > 0) {
        stateCache.bawSessionBundle = val;
        writeLocalStateFile();
        return val;
      }
    } catch (err) {
      dbConnected = false;
      logger.warn(
        { err: (err as Error).message },
        'loadBawSessionBundle DB read failed — using local fallback',
      );
    }
  }
  return stateCache.bawSessionBundle;
}

export async function recordClaimSuccess(
  entry: Omit<ClaimLogEntry, 'id' | 'createdAt'>,
): Promise<PersistedState> {
  const nowIso = new Date().toISOString();
  const fullEntry: ClaimLogEntry = { ...entry, createdAt: nowIso };

  stateCache.totalClaimedUsdt = addDecimalUsdtStrings(stateCache.totalClaimedUsdt, entry.amountUsdt);
  stateCache.totalClaimsCount += 1;
  stateCache.lastClaimAt = nowIso;
  stateCache.lastClaimTxHash = entry.txHash;
  stateCache.lastClaimAmountUsdt = entry.amountUsdt;
  stateCache.recentLogs = [fullEntry, ...stateCache.recentLogs].slice(0, 25);
  writeLocalStateFile();

  await Promise.all([
    upsertDbKey('total_claimed_usdt', stateCache.totalClaimedUsdt),
    upsertDbKey('total_claims_count', String(stateCache.totalClaimsCount)),
    upsertDbKey('last_claim_at', nowIso),
    upsertDbKey('last_claim_tx_hash', entry.txHash ?? ''),
    upsertDbKey('last_claim_amount_usdt', entry.amountUsdt),
  ]);

  if (pool) {
    try {
      await pool.query(
        `INSERT INTO ${LOGS_TABLE}
           (wallet_address, agent_id, amount_usdt, tx_hash, claim_mode,
            verified_on_chain, usdt_balance_after, bnb_balance_after, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          entry.walletAddress,
          entry.agentId,
          entry.amountUsdt,
          entry.txHash,
          entry.claimMode,
          entry.verifiedOnChain,
          entry.usdtBalanceAfter,
          entry.bnbBalanceAfter,
          entry.notes,
        ],
      );
      dbConnected = true;
    } catch (err) {
      dbConnected = false;
      logger.warn({ err: (err as Error).message }, 'Failed to insert ambassador_claim_logs row');
    }
  }

  return getStateSnapshot();
}

export async function recordTransferLog(
  entry: Omit<TransferLogEntry, 'id' | 'createdAt'>,
): Promise<PersistedState> {
  const nowIso = new Date().toISOString();
  const fullEntry: TransferLogEntry = { ...entry, createdAt: nowIso };

  if (entry.status === 'TRANSFERRED') {
    stateCache.totalTransferredUsdt = addDecimalUsdtStrings(
      stateCache.totalTransferredUsdt,
      entry.amountUsdt,
    );
    stateCache.totalTransfersCount += 1;
    stateCache.lastTransferAt = nowIso;
    stateCache.lastTransferTxHash = entry.txHash;
    stateCache.lastTransferAmountUsdt = entry.amountUsdt;
  }

  stateCache.recentTransferLogs = [fullEntry, ...stateCache.recentTransferLogs].slice(0, 25);
  writeLocalStateFile();

  if (entry.status === 'TRANSFERRED') {
    await Promise.all([
      upsertDbKey('total_transferred_usdt', stateCache.totalTransferredUsdt),
      upsertDbKey('total_transfers_count', String(stateCache.totalTransfersCount)),
      upsertDbKey('last_transfer_at', nowIso),
      upsertDbKey('last_transfer_tx_hash', entry.txHash ?? ''),
      upsertDbKey('last_transfer_amount_usdt', entry.amountUsdt),
    ]);
  }

  if (pool) {
    try {
      await pool.query(
        `INSERT INTO ${TRANSFER_LOGS_TABLE}
           (from_wallet, to_wallet, amount_usdt, tx_hash, status, trigger_mode,
            verified_on_chain, usdt_balance_after, bnb_balance_after, error_code, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          entry.fromWallet,
          entry.toWallet,
          entry.amountUsdt,
          entry.txHash,
          entry.status,
          entry.triggerMode,
          entry.verifiedOnChain,
          entry.usdtBalanceAfter,
          entry.bnbBalanceAfter,
          entry.errorCode,
          entry.notes,
        ],
      );
      dbConnected = true;
    } catch (err) {
      dbConnected = false;
      logger.warn({ err: (err as Error).message }, 'Failed to insert ambassador_transfer_logs row');
    }
  }

  return getStateSnapshot();
}

export async function closeStorage(): Promise<void> {
  if (pool) {
    try {
      await pool.end();
    } catch {
      // ignore close errors during shutdown
    }
    pool = null;
  }
}
