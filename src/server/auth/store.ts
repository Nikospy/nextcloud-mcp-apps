/**
 * Persistent state of the authorization server, in one JSON file under DATA_DIR.
 *
 * - Nextcloud app passwords are encrypted (AES-256-GCM) with OAUTH_SECRET, or with a key generated
 *   on first start and kept next to the data (mode 600).
 * - OAuth access and refresh tokens are stored only as SHA-256 hashes.
 * - Authorization codes and pending sign-ins live in memory: they last minutes.
 *
 * Sized for one person up to a few thousand users. Every change is written at once, atomically
 * (temp file + rename).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../logger.js";

export interface ClientRecord {
  client_id: string;
  client_secret_hash?: string;
  client_name?: string;
  client_uri?: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
  created: number;
}

export interface Grant {
  id: string;
  clientId: string;
  instanceUrl: string;
  /** Encrypted Nextcloud app password. */
  tokenEnc: string;
  /** Null when Nextcloud would not say who the app password belongs to. */
  user: { id: string | null; username: string; name: string };
  created: number;
  lastUsed: number;
}

interface TokenRecord {
  grantId: string;
  clientId: string;
  kind: "access" | "refresh";
  expiresAt: number;
  resource: string;
  scope: string;
}

interface FileShape {
  version: 1;
  clients: Record<string, ClientRecord>;
  grants: Record<string, Grant>;
  /** sha256(token) → record */
  tokens: Record<string, TokenRecord>;
  /** sha256(refresh token) → grant id, for refresh tokens already rotated (reuse = theft signal). */
  rotated: Record<string, { grantId: string; expiresAt: number }>;
}

export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export class AuthStore {
  private data: FileShape = { version: 1, clients: {}, grants: {}, tokens: {}, rotated: {} };
  private key: Buffer;
  private file: string;

  constructor(dir: string, secret?: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "oauth.json");
    this.key = secret ? createHash("sha256").update(secret).digest() : AuthStore.loadOrCreateKey(join(dir, "secret.key"));
    if (existsSync(this.file)) {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as FileShape;
      if (parsed.version === 1) this.data = { ...this.data, ...parsed };
    }
    this.prune();
  }

  private static loadOrCreateKey(path: string): Buffer {
    if (existsSync(path)) return Buffer.from(readFileSync(path, "utf8").trim(), "base64");
    const key = randomBytes(32);
    writeFileSync(path, key.toString("base64"), { mode: 0o600 });
    return key;
  }

  // ---------------------------------------------------------------- persistence

  /** Written at once: a token handed to a client must survive a restart right after. */
  private save() {
    this.flush();
  }

  flush() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (err) {
      // Keep serving from memory; the next change tries again.
      logger.error("Could not save OAuth state", { file: this.file, error: (err as Error).message });
      return;
    }
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // not fatal (e.g. some mounted volumes)
    }
  }

  /** Drops expired tokens, grants with no live token for 60 days, and unused old clients. */
  prune(now = Date.now()) {
    for (const [h, t] of Object.entries(this.data.tokens)) if (t.expiresAt < now) delete this.data.tokens[h];
    for (const [h, r] of Object.entries(this.data.rotated)) if (r.expiresAt < now) delete this.data.rotated[h];
    const live = new Set(Object.values(this.data.tokens).map((t) => t.grantId));
    for (const g of Object.values(this.data.grants)) if (!live.has(g.id) && now - g.lastUsed > 60 * 864e5) delete this.data.grants[g.id];
    const used = new Set(Object.values(this.data.grants).map((g) => g.clientId));
    for (const c of Object.values(this.data.clients)) if (!used.has(c.client_id) && now - c.created > 30 * 864e5) delete this.data.clients[c.client_id];
    this.save();
  }

  // ---------------------------------------------------------------- crypto

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), enc].map((b) => b.toString("base64url")).join(".");
  }

  decrypt(value: string): string {
    const [iv, tag, enc] = value.split(".").map((p) => Buffer.from(p, "base64url"));
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  }

  // ---------------------------------------------------------------- clients

  getClient(id: string): ClientRecord | undefined {
    return this.data.clients[id];
  }

  clientCount(): number {
    return Object.keys(this.data.clients).length;
  }

  addClient(client: ClientRecord) {
    this.data.clients[client.client_id] = client;
    this.save();
  }

  // ---------------------------------------------------------------- grants

  getGrant(id: string): Grant | undefined {
    return this.data.grants[id];
  }

  /** The previous grant of the same Nextcloud user on the same instance through the same client. */
  findGrant(clientId: string, instanceUrl: string, userId: string | null): Grant | undefined {
    if (userId === null) return undefined;
    return Object.values(this.data.grants).find((g) => g.clientId === clientId && g.instanceUrl === instanceUrl && g.user.id === userId);
  }

  addGrant(grant: Grant) {
    this.data.grants[grant.id] = grant;
    this.save();
  }

  touchGrant(id: string) {
    const g = this.data.grants[id];
    if (g && Date.now() - g.lastUsed > 60_000) {
      g.lastUsed = Date.now();
      this.save();
    }
  }

  revokeGrant(id: string) {
    delete this.data.grants[id];
    for (const [h, t] of Object.entries(this.data.tokens)) if (t.grantId === id) delete this.data.tokens[h];
    for (const [h, r] of Object.entries(this.data.rotated)) if (r.grantId === id) delete this.data.rotated[h];
    this.save();
  }

  // ---------------------------------------------------------------- tokens

  issueTokens(grantId: string, clientId: string, resource: string, scope: string, accessTtlSec: number, refreshTtlSec: number) {
    const access = randomToken();
    const refresh = randomToken();
    const now = Date.now();
    this.data.tokens[hash(access)] = { grantId, clientId, kind: "access", expiresAt: now + accessTtlSec * 1000, resource, scope };
    this.data.tokens[hash(refresh)] = { grantId, clientId, kind: "refresh", expiresAt: now + refreshTtlSec * 1000, resource, scope };
    this.save();
    return { access, refresh, expiresIn: accessTtlSec };
  }

  findToken(token: string, kind: "access" | "refresh"): (TokenRecord & { hash: string }) | undefined {
    const h = hash(token);
    const t = this.data.tokens[h];
    if (!t || t.kind !== kind || t.expiresAt < Date.now()) return undefined;
    return { ...t, hash: h };
  }

  /** Marks a refresh token as used. Returns the grant id when this token was already rotated once. */
  rotateRefresh(token: string): string | undefined {
    const h = hash(token);
    const reused = this.data.rotated[h];
    if (reused) return reused.grantId;
    const t = this.data.tokens[h];
    if (t) {
      delete this.data.tokens[h];
      this.data.rotated[h] = { grantId: t.grantId, expiresAt: t.expiresAt };
      this.save();
    }
    return undefined;
  }

  wasRotated(token: string): string | undefined {
    return this.data.rotated[hash(token)]?.grantId;
  }

  revokeToken(token: string) {
    const h = hash(token);
    if (this.data.tokens[h]) {
      delete this.data.tokens[h];
      this.save();
    }
  }
}
