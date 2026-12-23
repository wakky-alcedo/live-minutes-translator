/* All settings come from environment variables (optionally loaded from .env).
   Secrets (team domain, AUD tag, hostname) are never hard-coded. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const envFile = resolve(ROOT, process.env.ENV_FILE || ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = (k, d = "") => (process.env[k] ?? d).trim();
const int = (k, d) => {
  const v = Number.parseInt(env(k, String(d)), 10);
  return Number.isFinite(v) ? v : d;
};
const bool = k => /^(1|true|yes|on)$/i.test(env(k));

export function loadConfig() {
  const teamDomain = env("ACCESS_TEAM_DOMAIN").replace(/\/+$/, "");
  const cfg = {
    root: ROOT,
    host: "127.0.0.1",                       // never listen on anything else
    port: int("APP_PORT", 8790),
    dataDir: resolve(ROOT, env("DATA_DIR", "data")),

    access: {
      teamDomain,                            // https://<team>.cloudflareaccess.com
      aud: env("ACCESS_AUD").split(",").map(s => s.trim()).filter(Boolean),
      publicHostname: env("PUBLIC_HOSTNAME").toLowerCase(),   // minutes.example.com
    },

    // Tailscale: `tailscale serve` proxies the tailnet to 127.0.0.1:TS_PORT and adds Tailscale-User-Login
    // (it strips that header if a client sends it). Default off.
    tailscale: {
      enabled: bool("TAILSCALE_ACCESS"),
      port: int("TS_PORT", 8792),
      hostname: env("TS_HOSTNAME").toLowerCase().replace(/\.$/, ""),   // <machine>.<tailnet>.ts.net
      allowed: env("TS_ALLOWED_LOGINS").toLowerCase().split(",").map(s => s.trim()).filter(Boolean),
    },

    dev: {
      noAuth: bool("DEV_NO_AUTH"),           // default off
      port: int("DEV_PORT", 8791),           // separate listener; the tunnel must never point here
    },

    // MCP (for AI assistants): its own listener on 127.0.0.1, on only when MCP_TOKEN is set
    mcp: {
      port: int("MCP_PORT", 8794),
      token: env("MCP_TOKEN"),
      name: env("MCP_NAME", "MCP"),          // the editor's name in presence and version history
    },

    limits: {
      maxLineChars: int("MAX_LINE_CHARS", 10000),    // longer lines are saved but not translated (long ones are translated in pieces)
      maxStoreChars: int("MAX_STORE_CHARS", 20000),   // longer lines are refused
      maxLines: int("MAX_LINES", 50000),
      ratePerMin: int("RATE_PER_MIN", 1200),           // translations per person per minute
      maxPendingPerUser: int("MAX_PENDING_PER_USER", 5000),
      maxImageBytes: int("MAX_IMAGE_MB", 5) * 1024 * 1024,         // one pasted image
      maxImageTotalBytes: int("MAX_IMAGE_TOTAL_MB", 2048) * 1024 * 1024,
      imagesPerMin: int("IMAGES_PER_MIN", 30),        // uploads per person per minute
      maxDocs: int("MAX_DOCS", 500),
      maxTabsPerDoc: int("MAX_TABS_PER_DOC", 50),
      keepVersions: int("KEEP_VERSIONS", 200),        // automatic versions kept per document (named ones are always kept)
      versionQuietMs: int("VERSION_QUIET_SEC", 120) * 1000,   // a version is saved once editing pauses this long
      versionMaxMs: int("VERSION_MAX_SEC", 600) * 1000,       // and at least this often while editing goes on
    },

    logSalt: env("LOG_SALT", "change-me"),
  };

  const miss = [];
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/i.test(teamDomain)) miss.push("ACCESS_TEAM_DOMAIN (https://<team>.cloudflareaccess.com)");
  if (!cfg.access.aud.length) miss.push("ACCESS_AUD");
  if (!/^[a-z0-9.-]+$/.test(cfg.access.publicHostname)) miss.push("PUBLIC_HOSTNAME (host name only)");
  const ts = cfg.tailscale;
  if (ts.enabled && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(ts.hostname)) throw new Error("TAILSCALE_ACCESS=1 needs TS_HOSTNAME (<machine>.<tailnet>.ts.net)");
  if (miss.length) {
    // the Cloudflare listener needs all three; without them it is not started, which is only
    // allowed when another way in is configured
    if (!cfg.dev.noAuth && !ts.enabled) throw new Error("missing or invalid settings: " + miss.join(", "));
    cfg.access = null;
  }
  if (cfg.mcp.token && cfg.mcp.token.length < 32) throw new Error("MCP_TOKEN must be at least 32 characters (openssl rand -hex 32)");
  const ports = [cfg.access && cfg.port, ts.enabled && ts.port, cfg.dev.noAuth && cfg.dev.port, cfg.mcp.token && cfg.mcp.port].filter(Boolean);
  if (new Set(ports).size !== ports.length) throw new Error("APP_PORT, TS_PORT, DEV_PORT and MCP_PORT must differ");
  return cfg;
}
