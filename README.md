# JAGER Ambassador & Referral Auto-Claimer + Auto-Transfer Bot

Standalone, completely isolated TypeScript Telegram bot (`telegraf` + `@binance/agentic-wallet` + `viem`) dedicated to connecting your primary referrer Binance Agentic Wallet (`noyonislam.ai` / `0x85377229b28515432cCF1e1c4999BB71C9AdBE11`), automatically claiming **Ambassador / Referral Rewards** from `https://jager.live` on **BNB Smart Chain Mainnet (`chainId: 56`)** at a customizable interval (**1m / 5m / 10m / 15m**), and immediately auto-transferring a configured BEP-20 USDT amount to your **Secondary Wallet** via `@binance/agentic-wallet`.

---

## Key Isolation & Security Guarantees

- **100% Isolated Project:** Dedicated Telegram bot token (`AMBASSADOR_TELEGRAM_BOT_TOKEN`), dedicated `baw` session directory (`ambassador-main`), dedicated local state directory (`.ambassador-data`), and dedicated PostgreSQL tables (`ambassador_claimer_state`, `ambassador_claim_logs`, `ambassador_transfer_logs`). Zero overlap with your main bot.
- **Admin-Only Access:** Strictly restricted to numeric Telegram user IDs listed in `ADMIN_TELEGRAM_IDS`.
- **MPC Keyless Only:** Powered by `@binance/agentic-wallet` (`baw`) QR pairing. Never asks for, accepts, or stores seed phrases or private keys.
- **LOW / MEDIUM Gas Only:** Every on-chain claim and BEP-20 USDT transfer TX uses `viem` simulation + `estimateGas` with a strict LOW/MEDIUM gas buffer (`1.25x`, capped at `1,500,000` gas) and BNB preflight checks.

---

## Target Network, Endpoints & Contracts (BSC Mainnet — `chainId: 56`)

| Item | Value |
| --- | --- |
| Network | BNB Smart Chain Mainnet (`chainId: 56`) |
| Target Referrer Agent ID | `noyonislam.ai` |
| Target Referrer Address | `0x85377229b28515432cCF1e1c4999BB71C9AdBE11` |
| JAGER Mint Contract | `0x3643A907f875fA9B740e1C0747E91b5aA5222aB8` |
| BEP-20 USDT Contract | `0x55d398326f99059fF775485246999027B3197955` |
| JAGER Official Payer Wallet | `0xd12c402c080b2E43E7Cc044e69af17a4c9AdbF1A` (checked live for fund availability) |
| Reward Endpoints | `GET/POST https://jager.live/api/invite-rewards`, `GET https://jager.live/api/agent/status` |

---

## Post-Claim Auto-Transfer to Secondary Wallet

Immediately after each successful Ambassador/Referral reward claim:
1. Checks safety guards (`autoTransferEnabled === true`, valid Secondary Wallet set, non-self address, `transferAmountUsdt > 0`, active `baw` session, Developer Mode ON, sufficient BEP-20 USDT balance, and sufficient BNB gas for LOW/MEDIUM gas).
2. Simulates BEP-20 `USDT.transfer(secondaryWallet, amountWei)` via `viem` and executes via `baw contract-call preview` → `execute` on BSC Mainnet (`chainId: 56`).
3. Verifies on-chain receipt + exact ERC-20 `Transfer(from → to, amountWei)` event log via `viem`, persists the transfer log, and reports the **Secondary Wallet**, **Sent USDT Amount**, **Transfer TX Hash**, and **updated USDT & BNB gas balances** (or exact skip/failure reason) directly in Telegram.
4. Supports `/test_transfer` (`🚀 Test Transfer`) for safe manual one-off transfer testing.

---

## Telegram Commands & Inline Controls

| Inline Button | Command | Action |
| --- | --- | --- |
| `🔗 Connect Referrer Wallet` | `/connect` | Generates Binance Agentic Wallet QR + pairing link for `ambassador-main`, persists session bundle, and warns clearly if a different wallet address is paired. |
| `▶️ Start Auto-Claim` | `/start_loop` | Persists `autoClaimEnabled = true` and starts the mutex-guarded auto-claim loop at your selected interval. |
| `⏹️ Stop Auto-Claim` | `/stop_loop` | Stops the loop and persists `autoClaimEnabled = false`. |
| `⏱️ 1 Min` / `5 Min` / `10 Min` / `15 Min` | `/interval_1`, `/interval_5`, `/interval_10`, `/interval_15` | Switches loop interval (`60s / 300s / 600s / 900s`), persists across restarts, and reschedules immediately. |
| `💼 Set Transfer Wallet` | `/set_transfer_wallet [0x...]` | Sets (or clears) the BEP-20 Secondary Wallet address for automatic post-claim USDT transfers. |
| `💵 Set Transfer Amount` | `/set_transfer_amount [USDT]` | Sets the exact USDT amount (e.g. `2` or `4`) to auto-transfer after each successful claim. |
| `🔁 Auto-Transfer: ON/OFF` | `/toggle_auto_transfer` | Toggles automatic post-claim BEP-20 USDT transfer ON or OFF (persisted). |
| `🚀 Test Transfer` | `/test_transfer` | Runs a manual one-off BEP-20 USDT transfer of the configured amount to the Secondary Wallet. |
| `⚡ Claim Now` | `/claim_now` | Immediately checks `https://jager.live`, claims available rewards, runs post-claim Auto-Transfer if enabled, and sends a detailed report. |
| `📊 Status` | `/status` | Shows live `baw` session health, BSC USDT/BNB balances, `jager.live` pending/paid rewards, payer wallet fund, auto-transfer config, active interval, and totals. |
| — | `/disconnect` | Cleanly signs out and clears the isolated `ambassador-main` session bundle. |

---

## Local Setup

```bash
cp .env.example .env
# Fill in AMBASSADOR_TELEGRAM_BOT_TOKEN and ADMIN_TELEGRAM_IDS in .env

npm install
npm run typecheck
npm run build
npm start
```

---

## Railway Deployment (Separate Independent Service)

1. Create a **brand-new** Railway service (do NOT deploy over your existing main bot).
2. Deploy the clean `jager-ambassador-claimer-deploy` folder (includes `nixpacks.toml` and `railway.toml` with `/health` healthcheck).
3. Configure environment variables in Railway:
   - `AMBASSADOR_TELEGRAM_BOT_TOKEN` (dedicated new bot token from `@BotFather`)
   - `ADMIN_TELEGRAM_IDS` (your numeric Telegram user ID)
   - `AMBASSADOR_DATABASE_URL` (optional PostgreSQL URL for cross-redeploy session, interval, loop, and auto-transfer persistence)
   - `BSC_RPC_URL` (default `https://bsc-dataseed.binance.org`)
   - `TARGET_REFERRER_AGENT_ID=noyonislam.ai`
   - `TARGET_REFERRER_ADDRESS=0x85377229b28515432cCF1e1c4999BB71C9AdBE11`
4. Open your new Telegram bot, tap `🔗 Connect Referrer Wallet`, configure `💼 Set Transfer Wallet`, `💵 Set Transfer Amount`, toggle `🔁 Auto-Transfer`, pick your interval (`1m / 5m / 10m / 15m`), and tap `▶️ Start Auto-Claim`.
