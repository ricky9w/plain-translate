import { existsSync, readFileSync } from "node:fs";
import { bindings, defineConfig, defineWorker } from "cf/config";

interface LocalCloudflareConfig {
  domains?: string[];
  d1DatabaseId?: string;
  d1DatabaseName?: string;
  authMode?: "access" | "passphrase";
  cfAccessTeamDomain?: string;
  cfAccessAud?: string;
}

function loadLocalConfig(): LocalCloudflareConfig {
  const localUrl = new URL("./cloudflare.local.json", import.meta.url);
  if (!existsSync(localUrl)) return {};
  return JSON.parse(readFileSync(localUrl, "utf8")) as LocalCloudflareConfig;
}

const local = loadLocalConfig();
const domains = local.domains?.length
  ? local.domains
  : process.env.CF_SYNC_DOMAIN
    ? [process.env.CF_SYNC_DOMAIN]
    : ["sync.example.com"];
const d1DatabaseId =
  local.d1DatabaseId || process.env.CF_SYNC_D1_ID || "00000000-0000-0000-0000-000000000000";
const d1DatabaseName = local.d1DatabaseName || process.env.CF_SYNC_D1_NAME || "plain-translate-sync";
const authMode: "access" | "passphrase" =
  local.authMode ??
  (process.env.CF_SYNC_AUTH_MODE === "passphrase" ? "passphrase" : "access");
const cfAccessTeamDomain =
  local.cfAccessTeamDomain ||
  process.env.CF_ACCESS_TEAM_DOMAIN ||
  "your-team.cloudflareaccess.com";
const cfAccessAud =
  local.cfAccessAud ||
  process.env.CF_ACCESS_AUD ||
  "replace-with-your-cloudflare-access-aud";

export const worker = defineWorker({
  name: "plain-translate-sync",
  entrypoint: "./src/index.ts",
  compatibilityDate: "2026-12-07",
  compatibilityFlags: ["nodejs_compat"],
  domains,
  workersDev: false,
  observability: {
    enabled: true,
    logs: {
      enabled: true,
      headSamplingRate: 1,
    },
    traces: {
      enabled: true,
      headSamplingRate: 0.1,
    },
  },
  env: {
    DB: bindings.d1({ id: d1DatabaseId, name: d1DatabaseName }),
    AUTH_MODE: bindings.text<"access" | "passphrase">(authMode),
    CF_ACCESS_TEAM_DOMAIN: bindings.text<string>(cfAccessTeamDomain),
    CF_ACCESS_AUD: bindings.text<string>(cfAccessAud),
    ENCRYPTION_KEY: bindings.secret(),
    // Uncomment when AUTH_MODE is set to "passphrase":
    // ADMIN_PASSPHRASE: bindings.secret(),
  },
});

export default defineConfig({
  worker,
});
