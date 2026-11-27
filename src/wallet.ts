import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { Address, Hex } from 'viem';
import { AMBASSADOR_SESSION_KEY, BSC_CHAIN_ID, config } from './config';
import { normalizeEvmAddress, readOnChainAgentHandle } from './bsc';
import {
  getStateSnapshot,
  loadBawSessionBundle,
  saveBawSessionBundle,
  savePairedWalletInfo,
} from './storage';
import { logger } from './logger';

// Resolve local @binance/agentic-wallet CLI binary
function resolveBawBin(): string {
  const localCandidate = path.resolve(
    __dirname,
    '..',
    'node_modules',
    '@binance',
    'agentic-wallet',
    'dist',
    'index.js',
  );
  if (fs.existsSync(localCandidate)) return localCandidate;

  try {
    const pkgPath = require.resolve('@binance/agentic-wallet/package.json');
    const pkgDir = path.dirname(pkgPath);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      bin?: string | Record<string, string>;
      main?: string;
    };
    const relBin =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : pkg.bin?.baw ?? Object.values(pkg.bin ?? {})[0] ?? pkg.main ?? 'dist/index.js';
    const resolved = path.resolve(pkgDir, relBin);
    if (fs.existsSync(resolved)) return resolved;
  } catch {
    // Package not installed yet
  }
  return localCandidate;
}

const BAW_BIN = resolveBawBin();

export function bawAvailable(): boolean {
  return fs.existsSync(BAW_BIN);
}

export function getAmbassadorSessionDir(): string {
  return path.join(config.AMBASSADOR_BAW_SESSION_ROOT, AMBASSADOR_SESSION_KEY);
}

export interface BawError extends Error {
  isSessionExpired?: boolean;
  isTransientNetwork?: boolean;
  rawDetail?: string;
}

export interface PairingPayload {
  alreadyConnected: boolean;
  qrCodeId: string;
  urlForWeb: string;
  pairingCode?: string;
  expireAt: number;
  walletAddress?: Address;
  agentId?: string | null;
}

export interface AmbassadorWalletHealth {
  connected: boolean;
  sessionExpired: boolean;
  walletAddress: Address | null;
  agentId: string | null;
  addressMatchesTarget: boolean;
  agentIdMatchesTarget: boolean;
  devModeEnabled: boolean | null;
  devModeExpired: boolean;
  devModeBalanceExceeded: boolean;
  quotaExhausted: boolean;
  error?: string;
}

export interface BawContractCallResult {
  txHash: Hex;
  requestId: string;
  appliedGasLimit: number;
}

// Strict LOW/MEDIUM gas limits for any on-chain claim TX
const BAW_MIN_GAS_LIMIT = 21_000;
const BAW_LOW_MEDIUM_MAX_GAS = 1_500_000;
const PRIMARY_GAS_BUFFER = 1.25;
const RETRY_GAS_BUFFER = 1.45;

let pairingNonce = 0;
let execChainLock: Promise<void> = Promise.resolve();

function unwrap(raw: Record<string, unknown>): Record<string, unknown> {
  if (raw.data != null && typeof raw.data === 'object') return raw.data as Record<string, unknown>;
  if (raw.result != null && typeof raw.result === 'object') {
    return raw.result as Record<string, unknown>;
  }
  return raw;
}

function parseBoolish(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['true', '1', 'enabled', 'yes'].includes(s)) return true;
    if (['false', '0', 'disabled', 'no'].includes(s)) return false;
  }
  return null;
}

function toFiniteNumber(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function extractBscAddress(raw: Record<string, unknown>): Address | null {
  const p = unwrap(raw);
  if (Array.isArray(p.addresses)) {
    for (const entry of p.addresses as Array<{ chain?: string; address?: string }>) {
      const chain = (entry.chain ?? '').replace(/\s/g, '').toUpperCase();
      if (
        ['BSC', 'BNB', 'BNBCHAIN', 'BNBSMARTCHAIN'].includes(chain) &&
        entry.address &&
        /^0x[0-9a-fA-F]{40}$/.test(entry.address)
      ) {
        return normalizeEvmAddress(entry.address, 'baw.bscAddress');
      }
    }
    for (const entry of p.addresses as Array<{ address?: string }>) {
      if (entry.address && /^0x[0-9a-fA-F]{40}$/.test(entry.address)) {
        return normalizeEvmAddress(entry.address, 'baw.evmAddress');
      }
    }
  }
  for (const key of ['bsc', 'bnb', 'bnbChain', 'address']) {
    const val = p[key];
    if (typeof val === 'string' && /^0x[0-9a-fA-F]{40}$/.test(val)) {
      return normalizeEvmAddress(val, `baw.${key}`);
    }
  }
  return null;
}

function extractAgentIdName(raw: Record<string, unknown>): string | null {
  const p = unwrap(raw);
  if (p.claimed === false) return null;
  const candidate = p.agentId ?? p.agent_id ?? p.name;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Runs `node <baw> <args...> --json` with strict HOME / USERPROFILE isolation
 * pinned to `<AMBASSADOR_BAW_SESSION_ROOT>/ambassador-main`.
 */
export async function callAmbassadorBaw(args: string[], timeoutMs = 30_000): Promise<unknown> {
  if (!bawAvailable()) {
    throw new Error(
      `@binance/agentic-wallet CLI binary not found at ${BAW_BIN}. Run "npm install" first.`,
    );
  }

  const sessionDir = getAmbassadorSessionDir();
  fs.mkdirSync(sessionDir, { recursive: true });

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BAW_BIN, ...args, '--json'], {
      env: {
        ...process.env,
        HOME: sessionDir,
        USERPROFILE: sessionDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`baw [${args.join(' ')}] timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);

    child.on('error', (spawnErr) => {
      clearTimeout(timer);
      reject(new Error(`Failed to launch baw CLI: ${spawnErr.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = (stderr.trim() || stdout.trim()).replace(/\s+/g, ' ');
        const isTransientNetwork =
          /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network error|tls|certificate|502|503|504|429|rate.?limit/i.test(
            detail,
          );
        const isExpired =
          !isTransientNetwork &&
          /SESSION_EXPIRED|UNCONNECTED|TOKEN_EXPIRED|LOGIN_EXPIRED|INVALID_SESSION|not.*logged|not.*signed.?in|please sign in|unauthorized/i.test(
            detail,
          );
        const shortDetail = detail.slice(0, 260);
        const err = new Error(
          isExpired
            ? `SESSION_EXPIRED: Ambassador Binance Wallet session expired or disconnected (${shortDetail || 'no local session'})`
            : `baw error (${code}): ${shortDetail}`,
        ) as BawError;
        err.isSessionExpired = isExpired;
        err.isTransientNetwork = isTransientNetwork;
        err.rawDetail = shortDetail;
        reject(err);
        return;
      }

      const trimmed = stdout.trim();
      try {
        resolve(JSON.parse(trimmed));
      } catch {
        const jsonStart = trimmed.indexOf('{');
        const jsonEnd = trimmed.lastIndexOf('}');
        if (jsonStart >= 0 && jsonEnd > jsonStart) {
          try {
            resolve(JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)));
            return;
          } catch {
            // fall through
          }
        }
        reject(new Error(`baw returned non-JSON output: ${trimmed.slice(0, 200)}`));
      }
    });
  });
}

// ─── Session Bundle Persistence (DB + Local Fallback) ────────────────────────

function listFilesRecursive(rootDir: string, currentDir = rootDir, acc: string[] = []): string[] {
  if (!fs.existsSync(currentDir)) return acc;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(rootDir, full, acc);
    } else if (entry.isFile()) {
      acc.push(path.relative(rootDir, full));
    }
    if (acc.length >= 60) break;
  }
  return acc;
}

export async function persistAmbassadorSessionBundle(): Promise<boolean> {
  try {
    const dir = getAmbassadorSessionDir();
    const relFiles = listFilesRecursive(dir);
    if (relFiles.length === 0) return false;

    const files: Record<string, string> = {};
    let totalBytes = 0;
    for (const rel of relFiles) {
      const buf = fs.readFileSync(path.join(dir, rel));
      totalBytes += buf.length;
      if (totalBytes > 512 * 1024) break;
      const posixRel = rel.split(path.sep).join('/');
      files[posixRel] = buf.toString('base64');
    }
    if (Object.keys(files).length === 0) return false;

    const bundle = JSON.stringify({ v: 1, sessionKey: AMBASSADOR_SESSION_KEY, savedAt: Date.now(), files });
    const ok = await saveBawSessionBundle(bundle);
    logger.info(
      { sessionKey: AMBASSADOR_SESSION_KEY, fileCount: Object.keys(files).length, totalBytes, dbSaved: ok },
      'Persisted ambassador-main baw session bundle',
    );
    return true;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'persistAmbassadorSessionBundle failed');
    return false;
  }
}

export async function restoreAmbassadorSessionBundle(force = false): Promise<boolean> {
  try {
    const dir = getAmbassadorSessionDir();
    if (!force && listFilesRecursive(dir).length > 0) {
      return false;
    }

    const raw = await loadBawSessionBundle();
    if (!raw) return false;

    const parsed = JSON.parse(raw) as { v?: number; files?: Record<string, string> };
    if (!parsed?.files || typeof parsed.files !== 'object') return false;

    fs.mkdirSync(dir, { recursive: true });
    const resolvedRoot = path.resolve(dir);
    let restoredCount = 0;

    for (const [relPosix, b64] of Object.entries(parsed.files)) {
      if (typeof b64 !== 'string' || !relPosix || relPosix.includes('..') || path.isAbsolute(relPosix)) {
        continue;
      }
      const targetPath = path.resolve(resolvedRoot, ...relPosix.split('/'));
      if (!targetPath.startsWith(resolvedRoot + path.sep)) continue;
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, Buffer.from(b64, 'base64'), { mode: 0o600 });
      restoredCount++;
    }

    if (restoredCount > 0) {
      logger.info(
        { sessionKey: AMBASSADOR_SESSION_KEY, restoredCount, dir },
        'Restored ambassador-main baw session bundle onto disk',
      );
      return true;
    }
    return false;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'restoreAmbassadorSessionBundle failed');
    return false;
  }
}

export async function restoreAmbassadorSessionOnStartup(): Promise<void> {
  const restored = await restoreAmbassadorSessionBundle(false);
  if (restored) {
    const health = await ensureAmbassadorSessionActive().catch(() => null);
    logger.info(
      {
        connected: health?.connected ?? false,
        walletAddress: health?.walletAddress ?? null,
        addressMatchesTarget: health?.addressMatchesTarget ?? false,
      },
      'Startup ambassador-main session verification finished',
    );
  }
}

// ─── Pairing Flow (/connect) ─────────────────────────────────────────────────

export async function startReferrerPairing(): Promise<PairingPayload | null> {
  await restoreAmbassadorSessionBundle(false);
  try {
    const raw = (await callAmbassadorBaw(['auth', 'signin'], 15_000)) as Record<string, unknown>;
    const payload = unwrap(raw);

    if (raw.status === 'ALREADY_CONNECTED' || payload.status === 'ALREADY_CONNECTED') {
      const health = await ensureAmbassadorSessionActive();
      if (health.connected && health.walletAddress) {
        return {
          alreadyConnected: true,
          qrCodeId: '',
          urlForWeb: '',
          expireAt: Date.now() + 86_400_000,
          walletAddress: health.walletAddress,
          agentId: health.agentId,
        };
      }
    }

    const qrCodeId = String(payload.qrCodeId ?? payload.qrCode ?? payload.id ?? '');
    const urlForWeb = String(
      payload.urlForWeb ?? payload.qrCodeUrl ?? payload.url ?? payload.link ?? '',
    );
    const expireAt = Number(
      payload.expireAt ?? payload.expiry ?? payload.expiresAt ?? Date.now() + 300_000,
    );
    const pairingCode = payload.pairingCode != null ? String(payload.pairingCode) : undefined;

    if (!qrCodeId || !urlForWeb) {
      logger.error(
        { payloadKeys: Object.keys(payload) },
        'baw auth signin returned unexpected payload shape',
      );
      return null;
    }

    return {
      alreadyConnected: false,
      qrCodeId,
      urlForWeb,
      pairingCode,
      expireAt,
    };
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'startReferrerPairing failed');
    return null;
  }
}

export function waitForReferrerPairingVerification(
  qrCodeId: string,
  onConnected: (health: AmbassadorWalletHealth) => void,
  onFailed: (reason: string) => void,
): void {
  pairingNonce += 1;
  const myNonce = pairingNonce;

  void (async () => {
    try {
      await callAmbassadorBaw(['auth', 'verify', '--qrCodeId', qrCodeId], 310_000);
      if (pairingNonce !== myNonce) return;

      const health = await ensureAmbassadorSessionActive();
      if (pairingNonce !== myNonce) return;

      if (!health.connected || !health.walletAddress) {
        onFailed(
          health.error ??
            'Wallet paired, but BSC address could not be verified. Run /connect again.',
        );
        return;
      }

      await persistAmbassadorSessionBundle();
      onConnected(health);
    } catch (err) {
      if (pairingNonce !== myNonce) return;
      const msg = (err as Error).message ?? String(err);
      onFailed(
        /expired|QR_CODE_EXPIRED/i.test(msg)
          ? 'Pairing QR expired before approval. Tap 🔗 Connect Referrer Wallet for a fresh QR.'
          : `Pairing failed: ${msg.slice(0, 220)}`,
      );
    }
  })();
}

export async function disconnectReferrerWallet(): Promise<void> {
  pairingNonce += 1;
  try {
    await callAmbassadorBaw(['auth', 'signout'], 10_000);
  } catch {
    // ignore if already signed out
  }
  try {
    fs.rmSync(getAmbassadorSessionDir(), { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
  await Promise.all([saveBawSessionBundle(null), savePairedWalletInfo(null, null)]);
  logger.info({ sessionKey: AMBASSADOR_SESSION_KEY }, 'Disconnected ambassador-main wallet session');
}

// ─── Session Health & Identity Verification ──────────────────────────────────

export async function ensureAmbassadorSessionActive(): Promise<AmbassadorWalletHealth> {
  const stored = getStateSnapshot();
  const knownAddress =
    stored.pairedWalletAddress && /^0x[0-9a-fA-F]{40}$/.test(stored.pairedWalletAddress)
      ? normalizeEvmAddress(stored.pairedWalletAddress, 'stored.pairedWalletAddress')
      : null;

  const base: AmbassadorWalletHealth = {
    connected: false,
    sessionExpired: false,
    walletAddress: knownAddress,
    agentId: stored.pairedAgentId,
    addressMatchesTarget:
      knownAddress !== null &&
      knownAddress.toLowerCase() === config.TARGET_REFERRER_ADDRESS.toLowerCase(),
    agentIdMatchesTarget:
      stored.pairedAgentId !== null &&
      stored.pairedAgentId.toLowerCase() === config.TARGET_REFERRER_AGENT_ID.toLowerCase(),
    devModeEnabled: null,
    devModeExpired: false,
    devModeBalanceExceeded: false,
    quotaExhausted: false,
  };

  if (!bawAvailable()) {
    return {
      ...base,
      error: '@binance/agentic-wallet CLI binary is missing.',
    };
  }

  await restoreAmbassadorSessionBundle(false);

  let liveAddress: Address | null = null;
  let lastErr: BawError | null = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const raw = (await callAmbassadorBaw(['wallet', 'address'], 15_000)) as Record<string, unknown>;
      liveAddress = extractBscAddress(raw);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err as BawError;
      if (attempt < 2) {
        if (lastErr.isSessionExpired) {
          await restoreAmbassadorSessionBundle(true);
        }
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  }

  if (lastErr) {
    return {
      ...base,
      connected: false,
      sessionExpired: Boolean(lastErr.isSessionExpired),
      error: lastErr.isSessionExpired
        ? `SESSION_EXPIRED: Ambassador wallet session expired or disconnected (${lastErr.rawDetail ?? 're-pair required'}). Tap /connect to reconnect.`
        : `Binance Agentic Wallet CLI error: ${lastErr.rawDetail ?? lastErr.message.slice(0, 200)}`,
    };
  }

  if (!liveAddress) {
    return {
      ...base,
      connected: false,
      sessionExpired: true,
      error: 'SESSION_EXPIRED: Could not resolve BSC wallet address from baw session. Tap /connect.',
    };
  }

  // Resolve Agent ID via baw CLI and cross-check on-chain registrar
  let agentId: string | null = null;
  try {
    const agentRaw = (await callAmbassadorBaw(['wallet', 'agent-id'], 10_000)) as Record<
      string,
      unknown
    >;
    agentId = extractAgentIdName(agentRaw);
  } catch {
    // non-fatal
  }
  if (!agentId) {
    agentId = await readOnChainAgentHandle(liveAddress);
  }

  // Check Developer Mode & quota settings
  let devModeEnabled: boolean | null = null;
  let devModeExpired = false;
  let devModeBalanceExceeded = false;
  let quotaExhausted = false;

  try {
    const settingsRaw = unwrap(
      (await callAmbassadorBaw(['wallet', 'settings'], 15_000)) as Record<string, unknown>,
    );
    const devModeObj =
      settingsRaw.devMode != null && typeof settingsRaw.devMode === 'object'
        ? (settingsRaw.devMode as Record<string, unknown>)
        : null;

    if (devModeObj) {
      devModeEnabled = parseBoolish(devModeObj.enabled ?? devModeObj.isEnabled ?? devModeObj.status);
      devModeBalanceExceeded = parseBoolish(devModeObj.balanceExceeded) === true;
      if (devModeObj.expiresAt != null) {
        const rawExp = String(devModeObj.expiresAt);
        const ts = /^\d+$/.test(rawExp)
          ? rawExp.length <= 10
            ? Number(rawExp) * 1000
            : Number(rawExp)
          : Date.parse(rawExp);
        if (Number.isFinite(ts) && ts > 0 && ts < Date.now()) {
          devModeExpired = true;
        }
      }
      const devDaily = toFiniteNumber(devModeObj.dailyLimit, 0);
      const devUsed =
        settingsRaw.developerModeQuotaUsed == null
          ? null
          : toFiniteNumber(settingsRaw.developerModeQuotaUsed, 0);
      if (devDaily > 0 && devUsed != null && devUsed >= devDaily) {
        quotaExhausted = true;
      }
    } else if ('devMode' in settingsRaw && settingsRaw.devMode === null) {
      devModeEnabled = false;
    }

    const dailyLimit = toFiniteNumber(settingsRaw.dailyLimit, 0);
    const quotaUsed = toFiniteNumber(settingsRaw.quotaUsed, 0);
    const quotaLeft =
      settingsRaw.quotaLeft != null
        ? toFiniteNumber(settingsRaw.quotaLeft, Math.max(0, dailyLimit - quotaUsed))
        : Math.max(0, dailyLimit - quotaUsed);
    if (dailyLimit > 0 && quotaLeft <= 0) {
      quotaExhausted = true;
    }
  } catch (err) {
    const e = err as BawError;
    if (e.isSessionExpired) {
      return {
        ...base,
        walletAddress: liveAddress,
        agentId,
        addressMatchesTarget:
          liveAddress.toLowerCase() === config.TARGET_REFERRER_ADDRESS.toLowerCase(),
        agentIdMatchesTarget:
          agentId !== null && agentId.toLowerCase() === config.TARGET_REFERRER_AGENT_ID.toLowerCase(),
        connected: false,
        sessionExpired: true,
        error: `SESSION_EXPIRED: Ambassador session expired during settings check. Tap /connect to reconnect.`,
      };
    }
  }

  await savePairedWalletInfo(liveAddress, agentId);
  void persistAmbassadorSessionBundle();

  return {
    connected: true,
    sessionExpired: false,
    walletAddress: liveAddress,
    agentId,
    addressMatchesTarget:
      liveAddress.toLowerCase() === config.TARGET_REFERRER_ADDRESS.toLowerCase(),
    agentIdMatchesTarget:
      agentId !== null && agentId.toLowerCase() === config.TARGET_REFERRER_AGENT_ID.toLowerCase(),
    devModeEnabled,
    devModeExpired,
    devModeBalanceExceeded,
    quotaExhausted,
  };
}

// ─── LOW / MEDIUM Gas On-Chain Claim Execution via baw ───────────────────────

function clampLowMediumGasLimit(gas: number): number {
  return Math.min(BAW_LOW_MEDIUM_MAX_GAS, Math.max(BAW_MIN_GAS_LIMIT, Math.ceil(gas)));
}

function isOutOfGasPreviewError(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? err ?? '');
  return /351805|ran out of gas|out of gas|increase the gas limit/i.test(msg);
}

/**
 * Executes an on-chain claim transaction through the isolated `ambassador-main`
 * Binance Agentic Wallet session on BSC Mainnet (chainId: 56) using LOW/MEDIUM gas only.
 */
export async function executeOnChainClaimViaBaw(opts: {
  walletAddress: Address;
  to: Address;
  data: Hex;
  value?: bigint;
  estimatedGas?: bigint;
  fallbackGasLimit?: number;
  step?: string;
}): Promise<BawContractCallResult> {
  const value = opts.value ?? 0n;
  const step = opts.step ?? 'ambassador_claim';
  const fallbackGasLimit = opts.fallbackGasLimit ?? 250_000;

  const primaryGasLimit = clampLowMediumGasLimit(
    opts.estimatedGas != null
      ? Number(opts.estimatedGas) * PRIMARY_GAS_BUFFER
      : fallbackGasLimit,
  );

  // Serialize calls on ambassador-main to prevent nonce collisions
  const prevLock = execChainLock;
  let releaseLock!: () => void;
  const nextLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  execChainLock = prevLock.then(() => nextLock);

  try {
    await prevLock;

    const runPreview = async (gasLimit: number): Promise<Record<string, unknown>> => {
      const args = [
        'contract-call',
        'preview',
        '--binanceChainId',
        String(BSC_CHAIN_ID),
        '--from',
        opts.walletAddress,
        '--to',
        opts.to,
        '--value',
        value.toString(),
        '--inputData',
        opts.data,
        '--gasLimit',
        String(gasLimit),
      ];
      logger.info(
        { step, to: opts.to, selector: opts.data.slice(0, 10), gasLimit, gasTier: 'LOW_OR_MEDIUM' },
        'baw contract-call preview (ambassador-main)',
      );
      return (await callAmbassadorBaw(args, 30_000)) as Record<string, unknown>;
    };

    let appliedGasLimit = primaryGasLimit;
    let previewRaw: Record<string, unknown>;
    try {
      previewRaw = await runPreview(appliedGasLimit);
    } catch (previewErr) {
      const e = previewErr as BawError;
      if (e.isSessionExpired) throw e;
      if (isOutOfGasPreviewError(previewErr)) {
        appliedGasLimit = clampLowMediumGasLimit(
          Math.max(
            opts.estimatedGas != null ? Number(opts.estimatedGas) * RETRY_GAS_BUFFER : 0,
            appliedGasLimit * 1.25,
          ),
        );
        previewRaw = await runPreview(appliedGasLimit);
      } else {
        throw previewErr;
      }
    }

    const previewPayload = unwrap(previewRaw);
    const requestId = String(previewPayload.requestId ?? previewPayload.request_id ?? '');
    if (!requestId) {
      throw new Error(
        `baw contract-call preview returned no requestId: ${JSON.stringify(previewRaw).slice(0, 200)}`,
      );
    }

    const execRaw = (await callAmbassadorBaw(
      ['contract-call', 'execute', '--requestId', requestId],
      60_000,
    )) as Record<string, unknown>;
    const execPayload = unwrap(execRaw);

    if (String(execPayload.status ?? '').toUpperCase() === 'PENDING_CONFIRMATION') {
      throw new Error(
        'DEV_MODE_OFF: Binance App confirmation required (PENDING_CONFIRMATION). Enable Developer Mode on your Binance Agentic Wallet.',
      );
    }

    const txHash = String(
      execPayload.txHash ?? execPayload.transactionHash ?? execPayload.tx_hash ?? '',
    );
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      throw new Error(
        `baw contract-call execute returned invalid txHash: ${JSON.stringify(execRaw).slice(0, 200)}`,
      );
    }

    void persistAmbassadorSessionBundle();
    logger.info({ step, txHash, requestId, appliedGasLimit }, 'baw contract-call execute succeeded');
    return {
      txHash: txHash as Hex,
      requestId,
      appliedGasLimit,
    };
  } finally {
    releaseLock();
  }
}
