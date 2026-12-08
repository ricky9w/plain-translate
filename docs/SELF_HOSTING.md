# Self-Hosting Sync Worker

This guide covers deploying `packages/sync-worker` to your own Cloudflare account so Chrome and Safari installations can sync encrypted settings across devices. For general extension setup, see [README.md](../README.md).

## Architecture Overview

`packages/sync-worker` is a single-user Cloudflare Worker backed by Cloudflare D1 (SQLite):

- **Owner routes (`/pair`, `/admin`, `/admin/revoke`)** are protected by Cloudflare Access JWT verification (`AUTH_MODE="access"`) or an optional passphrase fallback (`AUTH_MODE="passphrase"`).
- **Device API routes (`/api/*`)** handle pairing and snapshot sync. Paired browsers authenticate with a high-entropy revocable Bearer token (`ptd_...`) whose SHA-256 hash is stored in D1.
- **Encryption at rest**: Synced snapshots (including LLM API keys and GitHub tokens) and one-time pairing tokens are encrypted in D1 with `AES-256-GCM` using `ENCRYPTION_KEY`.
- **Conflict control**: `PUT /api/sync/snapshot` enforces optimistic locking via `baseRevision` and returns `409 Conflict` with the latest remote snapshot when another device pushed first.

## Prerequisites

- A Cloudflare account with Workers and D1 enabled, plus a custom domain on Cloudflare DNS.
- Node.js 22.18+ and Bun installed (`bun install` already run at repo root).
- Cloudflare `cf` CLI signed in (`npx cf auth login` inside `packages/sync-worker`, or `CLOUDFLARE_API_TOKEN` in CI).

## 1. Create the D1 Database & Apply Schema

```bash
cd packages/sync-worker
npx cf d1 create plain-translate-sync
```

Copy the returned database UUID, then create your gitignored local configuration file from the template:

```bash
cp cloudflare.local.example.json cloudflare.local.json
```

Edit `packages/sync-worker/cloudflare.local.json`:

```json
{
  "domains": ["sync.yourdomain.com"],
  "d1DatabaseId": "<your-d1-database-uuid>",
  "d1DatabaseName": "plain-translate-sync",
  "authMode": "access",
  "cfAccessTeamDomain": "<your-team>.cloudflareaccess.com",
  "cfAccessAud": "<your-access-application-aud>"
}
```

> `cloudflare.config.ts` loads `cloudflare.local.json` automatically (falling back to environment variables `CF_SYNC_DOMAIN`, `CF_SYNC_D1_ID`, `CF_SYNC_D1_NAME`, `CF_SYNC_AUTH_MODE`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`). `cloudflare.local.json` is gitignored so `git pull` never conflicts with your deployment settings.

Apply the D1 migration remotely:

```bash
npx cf d1 migrations apply plain-translate-sync --remote
```

## 2. Configure Cloudflare Access (Recommended)

In the Cloudflare Zero Trust dashboard, create two Access Applications for your sync domain:

| Application Path | Policy | Purpose |
|---|---|---|
| `sync.yourdomain.com/pair*` and `sync.yourdomain.com/admin*` | **Allow** only your identity (Passkey, Email OTP, GitHub SSO, etc.) | Protects interactive device approval and device revocation |
| `sync.yourdomain.com/api/*` | **Bypass** | Allows the browser extension to call `/api/pair/*` and `/api/sync/*` directly with Bearer token authentication |

Copy your Zero Trust team domain (`<your-team>.cloudflareaccess.com`) and the protected application's **Application Audience (AUD) Tag** into `cloudflare.local.json`.

> **Passphrase fallback (no Cloudflare Access):** Set `"authMode": "passphrase"` in `cloudflare.local.json`, uncomment `ADMIN_PASSPHRASE` in `cloudflare.config.ts`, and upload it as a Worker secret alongside `ENCRYPTION_KEY`.

## 3. Deploy the Worker & Set Secrets

```bash
cd packages/sync-worker
npx cf deploy
```

Generate a 32-byte Base64 encryption key and store it as a Worker secret (keep a secure backup; losing `ENCRYPTION_KEY` makes existing D1 ciphertext unrecoverable):

```bash
openssl rand -base64 32
npx wrangler secret put ENCRYPTION_KEY --name plain-translate-sync
```

If using `passphrase` mode, also set `ADMIN_PASSPHRASE`:

```bash
npx wrangler secret put ADMIN_PASSPHRASE --name plain-translate-sync
```

Verify the Worker is live:

```bash
curl -sS https://sync.yourdomain.com/health
# {"ok":true}
```

## 4. Pair Devices & Manage Access

1. Open the Plain Translate popup, switch to the **Sync** tab, enter `https://sync.yourdomain.com`, and click **Connect & Pair**.
2. The browser opens `/pair?code=XXX-XXX`. Complete Cloudflare Access authentication, verify the pairing code matches the popup, and click **Approve**.
3. The extension picks up its one-time Bearer token automatically. If local settings are empty, the first remote snapshot pulls immediately; if local settings already exist, you choose whether to pull or push.
4. Visit `https://sync.yourdomain.com/admin` at any time to inspect paired devices and revoke lost or unused devices.

## Local Development

```bash
cd packages/sync-worker
cp .dev.vars.example .dev.vars
npx cf d1 migrations apply plain-translate-sync --local
bun run dev
```

For local testing against `http://localhost`, set `"authMode": "passphrase"` in `cloudflare.local.json`. The extension permits `http://` sync URLs only for loopback hosts (`localhost`, `127.0.0.1`, `::1`).

## Troubleshooting

| Symptom | Check |
|---|---|
| `/pair` returns `401 Missing Cloudflare Access JWT` | Confirm your Cloudflare Access application covers `/pair*` and `/admin*` and that you accessed the Worker via its custom domain. |
| Pairing fails with `403` on approve | Ensure the form POST is same-origin over HTTPS (not forwarded through a proxy stripping `Origin` / `Sec-Fetch-Site`). |
| Extension returns `401` on Pull/Push | The device token was revoked in `/admin` or the device row was cleared. Disconnect in the Sync tab and pair again. |
| `500 Server missing ENCRYPTION_KEY` | Run `npx wrangler secret put ENCRYPTION_KEY --name plain-translate-sync` and retry. |
