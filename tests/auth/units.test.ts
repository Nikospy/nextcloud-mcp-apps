import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isPublicAddress, publicFetch } from "../../src/server/auth/netguard.js";
import { AuthStore } from "../../src/server/auth/store.js";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("network guard", () => {
  it("classifies addresses", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
    for (const a of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) expect(isPublicAddress(a), a).toBe(true);
  });

  it("refuses private IP literals and names that resolve to private addresses", async () => {
    await expect(publicFetch("http://127.0.0.1:3458/")).rejects.toThrow(/private or reserved/);
    await expect(publicFetch("http://[::1]:3458/")).rejects.toThrow(/private or reserved/);
    await expect(publicFetch("http://localhost:3458/status.php")).rejects.toThrow(/private or reserved/);
  });
});

describe("store", () => {
  it("encrypts Nextcloud app passwords, hashes OAuth tokens, rotates refresh tokens and survives a reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "ncmcp-store-"));
    dirs.push(dir);
    const store = new AuthStore(dir);
    const enc = store.encrypt("app-password-secret");
    expect(enc).not.toContain("app-password-secret");
    expect(store.decrypt(enc)).toBe("app-password-secret");
    store.addGrant({ id: "g1", clientId: "c1", instanceUrl: "https://cloud.example.com", tokenEnc: enc, user: { id: "alice", username: "alice", name: "Alice" }, created: Date.now(), lastUsed: Date.now() });
    const t = store.issueTokens("g1", "c1", "https://m.example/mcp", "nextcloud", 3600, 86400);

    const reloaded = new AuthStore(dir);
    expect(reloaded.findToken(t.access, "access")?.grantId).toBe("g1");
    expect(reloaded.decrypt(reloaded.getGrant("g1")!.tokenEnc)).toBe("app-password-secret");
    // A reconnect looks up the previous grant of the same user on the same instance and client.
    expect(reloaded.findGrant("c1", "https://cloud.example.com", "alice")?.id).toBe("g1");
    expect(reloaded.findGrant("c1", "https://other.example.com", "alice")).toBeUndefined();
    expect(reloaded.findGrant("c1", "https://cloud.example.com", null)).toBeUndefined();
    const raw = JSON.stringify(reloaded);
    expect(raw).not.toContain(t.access);
    expect(raw).not.toContain("app-password-secret");
    expect(statSync(join(dir, "oauth.json")).mode & 0o777).toBe(0o600);

    expect(reloaded.rotateRefresh(t.refresh)).toBeUndefined();
    expect(reloaded.findToken(t.refresh, "refresh")).toBeUndefined();
    expect(reloaded.wasRotated(t.refresh)).toBe("g1");
    reloaded.revokeGrant("g1");
    expect(reloaded.findToken(t.access, "access")).toBeUndefined();
  });
});
