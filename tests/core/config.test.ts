import { describe, expect, it } from "vitest";
import { configProblems, type Config, loadConfig } from "../../src/server/config.js";

const base: Config = {
  nextcloudUrl: "https://cloud.example.com",
  nextcloudUser: "alice",
  nextcloudAppPassword: "app-pass",
  authToken: "",
  port: 3000,
  host: "127.0.0.1",
  allowedHosts: [],
  timezone: "Europe/Warsaw",
  publicUrl: "",
  logLevel: "info",
  oauth: { enabled: false, dataDir: "./data", secret: "", allowPrivateInstances: false, insecure: false },
};

describe("loadConfig", () => {
  it("reads the Nextcloud address at its root, wherever the user copied it from", () => {
    for (const value of [
      "https://cloud.example.com",
      "https://cloud.example.com/",
      "https://cloud.example.com/index.php/apps/calendar/",
      "https://cloud.example.com/remote.php/dav",
      "https://cloud.example.com/remote.php/dav/calendars/alice/",
      ' "https://cloud.example.com" ',
    ]) {
      expect(loadConfig({ NEXTCLOUD_URL: value }).nextcloudUrl, value).toBe("https://cloud.example.com");
    }
    // A Nextcloud in a sub-folder keeps the sub-folder.
    expect(loadConfig({ NEXTCLOUD_URL: "https://example.com/nextcloud/index.php/login" }).nextcloudUrl).toBe("https://example.com/nextcloud");
  });

  it("reads the shared account, the bearer token and the timezone", () => {
    const c = loadConfig({ NEXTCLOUD_USER: "alice", NEXTCLOUD_APP_PASSWORD: "app-pass", MCP_AUTH_TOKEN: "tok", TIMEZONE: "Europe/Berlin", PORT: "4000" });
    expect(c).toMatchObject({ nextcloudUser: "alice", nextcloudAppPassword: "app-pass", authToken: "tok", timezone: "Europe/Berlin", port: 4000, host: "127.0.0.1" });
  });

  it("takes API_TOKEN, the previous server's name for the bearer token, when MCP_AUTH_TOKEN is not set", () => {
    expect(loadConfig({ API_TOKEN: "old-name" }).authToken).toBe("old-name");
    expect(loadConfig({ MCP_AUTH_TOKEN: "new-name", API_TOKEN: "old-name" }).authToken).toBe("new-name");
  });

  it("turns OAuth on with PUBLIC_URL, unless OAUTH=off", () => {
    expect(loadConfig({}).oauth.enabled).toBe(false);
    expect(loadConfig({ PUBLIC_URL: "https://mcp.example.com/mcp" }).oauth.enabled).toBe(true);
    expect(loadConfig({ PUBLIC_URL: "https://mcp.example.com/mcp", OAUTH: "off" }).oauth.enabled).toBe(false);
    expect(loadConfig({ NEXTCLOUD_ALLOW_PRIVATE: "true" }).oauth.allowPrivateInstances).toBe(true);
  });

  it("falls back to a known log level and keeps an unknown one out", () => {
    expect(loadConfig({ LOG_LEVEL: "chatty" }).logLevel).toBe("info");
    expect(loadConfig({ LOG_LEVEL: "debug" }).logLevel).toBe("debug");
  });
});

describe("configProblems", () => {
  it("stdio needs the address, the user and an app password", () => {
    const problems = configProblems({ ...base, nextcloudUrl: "", nextcloudUser: "", nextcloudAppPassword: "" }, "stdio");
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/^Missing NEXTCLOUD_URL/);
    expect(problems[2]).toMatch(/Devices & sessions/);
    expect(problems[0]).not.toMatch(/PUBLIC_URL/);
  });

  it("HTTP without OAuth points to PUBLIC_URL as the alternative", () => {
    const problems = configProblems({ ...base, nextcloudAppPassword: "" }, "http");
    expect(problems).toEqual(["Missing NEXTCLOUD_APP_PASSWORD (Nextcloud → Settings → Security → Devices & sessions), or set PUBLIC_URL to let users sign in with OAuth"]);
  });

  it("HTTP with OAuth needs a well-formed PUBLIC_URL and nothing else", () => {
    const oauth = { ...base.oauth, enabled: true };
    expect(configProblems({ ...base, oauth, nextcloudUrl: "", nextcloudUser: "", nextcloudAppPassword: "", publicUrl: "https://mcp.example.com/mcp" }, "http")).toEqual([]);
    expect(configProblems({ ...base, oauth, publicUrl: "" }, "http")[0]).toMatch(/PUBLIC_URL must be the full URL/);
    expect(configProblems({ ...base, oauth, publicUrl: "http://mcp.example.com/mcp" }, "http")[0]).toMatch(/must use https/);
    expect(configProblems({ ...base, oauth, publicUrl: "https://mcp.example.com/other" }, "http")[0]).toMatch(/must end with \/mcp/);
    // http is allowed for local testing only.
    expect(configProblems({ ...base, oauth: { ...oauth, insecure: true }, publicUrl: "http://127.0.0.1:3000/mcp" }, "http")).toEqual([]);
  });
});
