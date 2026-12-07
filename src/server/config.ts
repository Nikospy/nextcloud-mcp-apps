/**
 * Runtime configuration, read once from environment variables.
 *
 * Three ways to run:
 * - stdio, or HTTP with one shared account: NEXTCLOUD_URL + NEXTCLOUD_USER + NEXTCLOUD_APP_PASSWORD
 *   (+ MCP_AUTH_TOKEN for HTTP).
 * - HTTP with OAuth for one Nextcloud: PUBLIC_URL + NEXTCLOUD_URL. Each user signs in to that Nextcloud.
 * - HTTP with OAuth for any Nextcloud: PUBLIC_URL only. Users enter their Nextcloud address when signing in.
 */

export interface Config {
  nextcloudUrl: string;
  nextcloudUser: string;
  /** App password of the shared account (Nextcloud → Settings → Security → Devices & sessions). */
  nextcloudAppPassword: string;
  /** Bearer token clients must send to the HTTP transport. Empty = no auth (local use only). API_TOKEN is accepted as its old name. */
  authToken: string;
  port: number;
  host: string;
  /** Hostnames accepted in the Host header (DNS rebinding protection). Empty = any. */
  allowedHosts: string[];
  /** IANA timezone for "today", floating times and date-only inputs. */
  timezone: string;
  /** Public URL of the MCP endpoint, used to compute the Claude widget domain. Optional. */
  publicUrl: string;
  logLevel: "debug" | "info" | "warn" | "error";
  oauth: {
    /** On when PUBLIC_URL is set, unless OAUTH=off. */
    enabled: boolean;
    /** Where grants and the encryption key are kept. */
    dataDir: string;
    /** Encryption secret for stored app passwords. Empty: a key file is generated in dataDir. */
    secret: string;
    /** Multi-instance mode: allow Nextcloud addresses on private networks. */
    allowPrivateInstances: boolean;
    /** Local testing only: http issuer and client metadata URLs. */
    insecure: boolean;
  };
}

/** What is missing for a transport, as human-readable lines. Empty = ready. */
export function configProblems(config: Config, transport: "stdio" | "http"): string[] {
  if (transport === "stdio" || !config.oauth.enabled) {
    const missing = [
      !config.nextcloudUrl && "NEXTCLOUD_URL (e.g. https://cloud.example.com)",
      !config.nextcloudUser && "NEXTCLOUD_USER",
      !config.nextcloudAppPassword && "NEXTCLOUD_APP_PASSWORD (Nextcloud → Settings → Security → Devices & sessions)",
    ].filter((x): x is string => Boolean(x));
    return missing.map((x) => `Missing ${x}${transport === "http" ? ", or set PUBLIC_URL to let users sign in with OAuth" : ""}`);
  }
  const problems: string[] = [];
  if (!/^https?:\/\//.test(config.publicUrl)) problems.push("PUBLIC_URL must be the full URL of the /mcp endpoint, e.g. https://mcp.example.com/mcp");
  else if (!config.publicUrl.startsWith("https://") && !config.oauth.insecure) problems.push("PUBLIC_URL must use https for OAuth");
  else if (!/\/mcp\/?$/.test(new URL(config.publicUrl).pathname)) problems.push("PUBLIC_URL must end with /mcp, e.g. https://mcp.example.com/mcp");
  return problems;
}

function clean(value: string | undefined): string {
  return (value ?? "").trim().replace(/^["']|["']$/g, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // "https://cloud.example.com/index.php/apps/calendar/" is still the Nextcloud at its root.
  const nextcloudUrl = clean(env.NEXTCLOUD_URL)
    .replace(/\/+$/, "")
    .replace(/\/index\.php(\/.*)?$/i, "")
    .replace(/\/remote\.php(\/dav)?(\/.*)?$/i, "");
  const publicUrl = clean(env.PUBLIC_URL);

  const logLevel = clean(env.LOG_LEVEL) || "info";
  return {
    nextcloudUrl,
    nextcloudUser: clean(env.NEXTCLOUD_USER),
    nextcloudAppPassword: clean(env.NEXTCLOUD_APP_PASSWORD),
    // API_TOKEN is what the previous server called it: still accepted, so existing clients keep working.
    authToken: clean(env.MCP_AUTH_TOKEN || env.API_TOKEN),
    port: Number(clean(env.PORT)) || 3000,
    host: clean(env.HOST) || "127.0.0.1",
    allowedHosts: clean(env.ALLOWED_HOSTS)
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean),
    timezone: clean(env.TIMEZONE) || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    publicUrl,
    logLevel: (["debug", "info", "warn", "error"].includes(logLevel) ? logLevel : "info") as Config["logLevel"],
    oauth: {
      enabled: Boolean(publicUrl) && clean(env.OAUTH).toLowerCase() !== "off",
      dataDir: clean(env.DATA_DIR) || "./data",
      secret: clean(env.OAUTH_SECRET),
      allowPrivateInstances: clean(env.NEXTCLOUD_ALLOW_PRIVATE) === "true",
      insecure: clean(env.MCP_DANGEROUSLY_ALLOW_INSECURE_ISSUER_URL) === "true",
    },
  };
}
