import * as dotenv from 'dotenv';
import * as path from 'path';
import { getAddress, isAddress, isHex, parseEther, parseUnits, type Address, type Hex } from 'viem';

dotenv.config();

export const AMBASSADOR_SESSION_KEY = 'ambassador-main' as const;

export const DEFAULT_REFERRER_AGENT_ID = 'noyonislam.ai' as const;
export const DEFAULT_REFERRER_ADDRESS: Address = getAddress(
  '0x85377229b28515432ccf1e1c4999bb71c9adbe11',
);

export const BSC_CHAIN_ID = 56 as const;

export const ALLOWED_INTERVAL_MINUTES = [1, 5, 10, 15] as const;
export type ClaimIntervalMinutes = (typeof ALLOWED_INTERVAL_MINUTES)[number];

export function isAllowedIntervalMinutes(value: number): value is ClaimIntervalMinutes {
  return (ALLOWED_INTERVAL_MINUTES as readonly number[]).includes(value);
}

export function normalizeIntervalMinutes(
  raw: number | string | null | undefined,
  fallback: ClaimIntervalMinutes = 1,
): ClaimIntervalMinutes {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (isAllowedIntervalMinutes(n)) return n;
  return fallback;
}

export const CONTRACTS = {
  MINT_CONTRACT: getAddress('0x3643a907f875fa9b740e1c0747e91b5aa5222ab8'),
  USDT: getAddress('0x55d398326f99059ff775485246999027b3197955'),
  JAGENT_TOKEN: getAddress('0x8e6442663a4f8c50b6132c68d42a30e7dfe4ae15'),
  JAGER_PAYER: getAddress('0xd12c402c080b2e43e7cc044e69af17a4c9adbf1a'),
} as const;

function parseAdminIds(raw: string | undefined): number[] {
  if (!raw) return [];
  const ids = raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
  return [...new Set(ids)];
}

function parseAddressOrDefault(raw: string | undefined, fallback: Address, label: string): Address {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (!isAddress(trimmed, { strict: false })) {
    throw new Error(`Invalid EVM address in ${label}: "${trimmed}"`);
  }
  return getAddress(trimmed.toLowerCase() as Address);
}

function parseOptionalAddress(raw: string | undefined, label: string): Address | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (!isAddress(trimmed, { strict: false })) {
    throw new Error(`Invalid EVM address in ${label}: "${trimmed}"`);
  }
  return getAddress(trimmed.toLowerCase() as Address);
}

function parseOptionalHex(raw: string | undefined, label: string): Hex | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (!isHex(trimmed)) {
    throw new Error(`Invalid hex calldata in ${label}: "${trimmed}"`);
  }
  return trimmed;
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.floor(n);
}

function parsePositiveFloat(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function parseBnbWei(raw: string | undefined, fallbackEth: string): bigint {
  const src = raw?.trim() || fallbackEth;
  try {
    const val = parseEther(src);
    return val > 0n ? val : parseEther(fallbackEth);
  } catch {
    return parseEther(fallbackEth);
  }
}

function parseBoolEnv(raw: string | undefined, fallback = false): boolean {
  if (!raw?.trim()) return fallback;
  const s = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function parseDefaultUsdtAmount(raw: string | undefined): string {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/^\$\s*/, '')
    .replace(/\s*usdt$/i, '')
    .trim();
  if (!cleaned || !/^\d+(?:\.\d{1,6})?$/.test(cleaned)) return '0.0000';
  try {
    const wei = parseUnits(cleaned, 18);
    if (wei <= 0n) return '0.0000';
    const [whole, frac = ''] = cleaned.split('.');
    const normWhole = whole.replace(/^0+(?=\d)/, '') || '0';
    const trimmedFrac = frac.replace(/0+$/, '');
    const paddedFrac = trimmedFrac.length >= 4 ? trimmedFrac : trimmedFrac.padEnd(4, '0');
    return `${normWhole}.${paddedFrac}`;
  } catch {
    return '0.0000';
  }
}

function resolveDefaultIntervalMinutes(): ClaimIntervalMinutes {
  if (process.env.DEFAULT_CLAIM_INTERVAL_MINUTES?.trim()) {
    return normalizeIntervalMinutes(process.env.DEFAULT_CLAIM_INTERVAL_MINUTES, 1);
  }
  if (process.env.CLAIM_INTERVAL_MS?.trim()) {
    const ms = Number(process.env.CLAIM_INTERVAL_MS.trim());
    if (Number.isFinite(ms) && ms > 0) {
      return normalizeIntervalMinutes(Math.round(ms / 60_000), 1);
    }
  }
  return 1;
}

export interface AppConfig {
  TELEGRAM_BOT_TOKEN: string;
  ADMIN_TELEGRAM_IDS: number[];
  TARGET_REFERRER_AGENT_ID: string;
  TARGET_REFERRER_ADDRESS: Address;
  BSC_RPC_URL: string;
  DATABASE_URL: string;
  AMBASSADOR_BAW_SESSION_ROOT: string;
  AMBASSADOR_DATA_DIR: string;
  DEFAULT_CLAIM_INTERVAL_MINUTES: ClaimIntervalMinutes;
  DEFAULT_AUTO_TRANSFER_ENABLED: boolean;
  DEFAULT_SECONDARY_WALLET_ADDRESS: Address | null;
  DEFAULT_TRANSFER_AMOUNT_USDT: string;
  MIN_CLAIM_USDT: number;
  MIN_BNB_GAS_WEI: bigint;
  JAGER_API_BASE_URL: string;
  AMBASSADOR_CLAIM_CONTRACT: Address | null;
  AMBASSADOR_CLAIM_CALLDATA: Hex | null;
  PORT: number;
  LOG_LEVEL: string;
}

const botToken = (
  process.env.AMBASSADOR_TELEGRAM_BOT_TOKEN ??
  process.env.TELEGRAM_BOT_TOKEN ??
  ''
).trim();

const adminIds = parseAdminIds(process.env.ADMIN_TELEGRAM_IDS);

export const config: AppConfig = {
  TELEGRAM_BOT_TOKEN: botToken,
  ADMIN_TELEGRAM_IDS: adminIds,
  TARGET_REFERRER_AGENT_ID: (process.env.TARGET_REFERRER_AGENT_ID ?? DEFAULT_REFERRER_AGENT_ID).trim(),
  TARGET_REFERRER_ADDRESS: parseAddressOrDefault(
    process.env.TARGET_REFERRER_ADDRESS,
    DEFAULT_REFERRER_ADDRESS,
    'TARGET_REFERRER_ADDRESS',
  ),
  BSC_RPC_URL: (process.env.BSC_RPC_URL ?? 'https://bsc-dataseed.binance.org').trim(),
  DATABASE_URL: (process.env.AMBASSADOR_DATABASE_URL ?? process.env.DATABASE_URL ?? '').trim(),
  AMBASSADOR_BAW_SESSION_ROOT: path.resolve(
    (process.env.AMBASSADOR_BAW_SESSION_ROOT ?? './.ambassador-baw-sessions').trim(),
  ),
  AMBASSADOR_DATA_DIR: path.resolve(
    (process.env.AMBASSADOR_DATA_DIR ?? './.ambassador-data').trim(),
  ),
  DEFAULT_CLAIM_INTERVAL_MINUTES: resolveDefaultIntervalMinutes(),
  DEFAULT_AUTO_TRANSFER_ENABLED: parseBoolEnv(process.env.DEFAULT_AUTO_TRANSFER_ENABLED, false),
  DEFAULT_SECONDARY_WALLET_ADDRESS: parseOptionalAddress(
    process.env.DEFAULT_SECONDARY_WALLET_ADDRESS,
    'DEFAULT_SECONDARY_WALLET_ADDRESS',
  ),
  DEFAULT_TRANSFER_AMOUNT_USDT: parseDefaultUsdtAmount(process.env.DEFAULT_TRANSFER_AMOUNT_USDT),
  MIN_CLAIM_USDT: parsePositiveFloat(process.env.MIN_CLAIM_USDT, 0.0001),
  MIN_BNB_GAS_WEI: parseBnbWei(process.env.MIN_BNB_GAS, '0.0005'),
  JAGER_API_BASE_URL: (process.env.JAGER_API_BASE_URL ?? 'https://jager.live').trim().replace(/\/+$/, ''),
  AMBASSADOR_CLAIM_CONTRACT: parseOptionalAddress(
    process.env.AMBASSADOR_CLAIM_CONTRACT,
    'AMBASSADOR_CLAIM_CONTRACT',
  ),
  AMBASSADOR_CLAIM_CALLDATA: parseOptionalHex(
    process.env.AMBASSADOR_CLAIM_CALLDATA,
    'AMBASSADOR_CLAIM_CALLDATA',
  ),
  PORT: parsePositiveInt(process.env.PORT, 3080, 1),
  LOG_LEVEL: (process.env.LOG_LEVEL ?? 'info').trim(),
};

export function validateStartupConfig(): void {
  if (!config.TELEGRAM_BOT_TOKEN) {
    throw new Error(
      'Missing AMBASSADOR_TELEGRAM_BOT_TOKEN in environment. Create a dedicated Telegram bot token via @BotFather.',
    );
  }
  if (config.ADMIN_TELEGRAM_IDS.length === 0) {
    throw new Error(
      'Missing ADMIN_TELEGRAM_IDS in environment. Provide at least one numeric Telegram user ID.',
    );
  }
}

export function isAdminTelegramId(userId: number | undefined): boolean {
  return typeof userId === 'number' && config.ADMIN_TELEGRAM_IDS.includes(userId);
}
