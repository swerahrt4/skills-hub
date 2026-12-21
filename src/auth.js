import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const COOKIE_NAME = "skills_sid";
export const USERNAME_RE = /^[a-z0-9_-]{3,24}$/;
const RESERVED_USERS = new Set(["system", "public", "private", "plugins", "users", "api", "mcp", "sse", "guest", "root"]);
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_ATTEMPTS = 12;

export function isLoopbackIp(addr) {
  const s = String(addr || "");
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}

export function getClientIp(req) {
  const remote = String(req?.socket?.remoteAddress || "");
  if (isLoopbackIp(remote)) {
    const cf = req.headers?.["cf-connecting-ip"];
    if (typeof cf === "string" && cf.trim()) return cf.trim().slice(0, 64);
    const xff = req.headers?.["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      const first = xff.split(",")[0].trim();
      if (first) return first.slice(0, 64);
    }
  }
  return remote || "unknown";
}

export function sha256Hex(val) {
  return crypto.createHash("sha256").update(String(val)).digest("hex");
}

export function safeEq(a, b) {
  const ba = Buffer.from(String(a || ""), "utf-8");
  const bb = Buffer.from(String(b || ""), "utf-8");
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

export function hashPassword(plain) {
  if (typeof plain !== "string" || plain.length < 8 || plain.length > 128) {
    throw new Error("Password must be 8-128 characters");
  }
  const salt = crypto.randomBytes(16);
  const dk = crypto.scryptSync(plain, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${salt.toString("hex")}$${dk.toString("hex")}`;
}

export function verifyPassword(plain, stored) {
  if (typeof plain !== "string" || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const salt = Buffer.from(parts[1], "hex");
    const expected = Buffer.from(parts[2], "hex");
    if (salt.length < 8 || expected.length !== 64) return false;
    const derived = crypto.scryptSync(plain, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function validateUsername(raw, { allowAdmin = false } = {}) {
  const u = String(raw || "").trim().toLowerCase();
  if (!USERNAME_RE.test(u)) {
    throw new Error("Username must be 3-24 chars (a-z, 0-9, _, -)");
  }
  if (RESERVED_USERS.has(u) || (!allowAdmin && u === "admin")) {
    throw new Error(`Username '${u}' is reserved`);
  }
  return u;
}

export function parseCookie(req, name = COOKIE_NAME) {
  const raw = req.headers?.cookie;
  if (!raw) return "";
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return "";
}

export function makeSessionCookie(req, sid, clear = false) {
  const remote = req.socket?.remoteAddress || "";
  const fwdProto = isLoopbackIp(remote) ? String(req.headers?.["x-forwarded-proto"] || "").toLowerCase() : "";
  const isHttps = Boolean(req.secure || fwdProto === "https");
  const parts = [
    `${COOKIE_NAME}=${clear ? "" : encodeURIComponent(sid)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${clear ? 0 : Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export function openAuthDb(authDbPath) {
  fs.mkdirSync(path.dirname(authDbPath), { recursive: true });
  const db = new DatabaseSync(authDbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin', 'user')),
      disabled INTEGER NOT NULL DEFAULT 0,
      max_skills INTEGER NOT NULL DEFAULT 50,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      sid_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      csrf TEXT NOT NULL,
      ip TEXT,
      created_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY,
      created_by TEXT NOT NULL,
      max_uses INTEGER NOT NULL DEFAULT 1,
      uses INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT UNIQUE NOT NULL,
      last_used_at INTEGER,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      ok INTEGER NOT NULL DEFAULT 1,
      detail TEXT NOT NULL DEFAULT ''
    );
    CREATE TRIGGER IF NOT EXISTS activity_logs_cap AFTER INSERT ON activity_logs
    BEGIN
      DELETE FROM activity_logs WHERE id <= NEW.id - 1000;
    END;
  `);
  return db;
}

export function createAuthService({ authDbPath, getAdminToken }) {
  const db = openAuthDb(authDbPath);
  const rateMap = new Map();

  const stmtCountAdmins = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'");
  const stmtUserByName = db.prepare("SELECT * FROM users WHERE username = ?");
  const stmtUserById = db.prepare("SELECT * FROM users WHERE id = ?");
  const stmtListUsers = db.prepare("SELECT id, username, role, disabled, max_skills, created_at FROM users ORDER BY id ASC");
  const stmtInsertUser = db.prepare(`
    INSERT INTO users (username, password_hash, role, disabled, max_skills, created_at)
    VALUES (?, ?, ?, 0, ?, ?)
  `);
  const stmtUpdateUser = db.prepare("UPDATE users SET disabled = ?, max_skills = ? WHERE id = ?");

  const stmtInsSession = db.prepare(`
    INSERT INTO sessions (sid_hash, user_id, csrf, ip, created_at, last_seen)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const stmtGetSession = db.prepare(`
    SELECT s.sid_hash, s.user_id, s.csrf, s.last_seen, u.username, u.role, u.disabled, u.max_skills
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.sid_hash = ?
  `);
  const stmtTouchSession = db.prepare("UPDATE sessions SET last_seen = ? WHERE sid_hash = ?");
  const stmtDelSession = db.prepare("DELETE FROM sessions WHERE sid_hash = ?");
  const stmtDelUserSessions = db.prepare("DELETE FROM sessions WHERE user_id = ?");
  const stmtPruneSessions = db.prepare("DELETE FROM sessions WHERE last_seen < ?");

  const stmtInsKey = db.prepare(`
    INSERT INTO api_keys (user_id, label, key_prefix, key_hash, revoked, created_at)
    VALUES (?, ?, ?, ?, 0, ?)
  `);
  const stmtLookupKey = db.prepare(`
    SELECT k.id AS key_id, k.user_id, k.last_used_at, k.revoked, u.username, u.role, u.disabled, u.max_skills
    FROM api_keys k
    JOIN users u ON u.id = k.user_id
    WHERE k.key_hash = ?
  `);
  const stmtTouchKey = db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?");
  const stmtListKeys = db.prepare(`
    SELECT id, label, key_prefix, last_used_at, revoked, created_at
    FROM api_keys WHERE user_id = ? ORDER BY id DESC
  `);
  const stmtRevokeKey = db.prepare("UPDATE api_keys SET revoked = 1 WHERE id = ? AND user_id = ?");

  const stmtInsInvite = db.prepare(`
    INSERT INTO invites (code, created_by, max_uses, uses, expires_at, revoked, created_at)
    VALUES (?, ?, ?, 0, ?, 0, ?)
  `);
  const stmtGetInvite = db.prepare("SELECT * FROM invites WHERE code = ?");
  const stmtListInvites = db.prepare("SELECT * FROM invites ORDER BY created_at DESC LIMIT 200");
  const stmtUseInvite = db.prepare("UPDATE invites SET uses = uses + 1 WHERE code = ? AND revoked = 0 AND uses < max_uses");
  const stmtRevokeInvite = db.prepare("UPDATE invites SET revoked = 1 WHERE code = ?");

  const stmtLogActivity = db.prepare(`
    INSERT INTO activity_logs (ts, actor, action, target, ok, detail)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const stmtListActivity = db.prepare("SELECT * FROM activity_logs ORDER BY id DESC LIMIT ?");

  function logActivity(actor, action, target, ok = true, detail = "") {
    try {
      const safeDetail = String(detail || "").replace(/skh_[A-Za-z0-9_-]+/g, "skh_[redacted]").slice(0, 240);
      stmtLogActivity.run(Date.now(), String(actor || "guest").slice(0, 40), String(action).slice(0, 64), String(target || "").slice(0, 128), ok ? 1 : 0, safeDetail);
    } catch {}
  }

  function listActivity(limit = 100) {
    return stmtListActivity.all(Math.max(1, Math.min(500, Number(limit) || 100)));
  }

  function checkRateLimit(ip) {
    const now = Date.now();
    const rec = rateMap.get(ip);
    if (!rec) return { blocked: false, retrySec: 0 };
    if (now - rec.firstAt > RATE_WINDOW_MS) {
      rateMap.delete(ip);
      return { blocked: false, retrySec: 0 };
    }
    if (rec.count >= RATE_MAX_ATTEMPTS) {
      return { blocked: true, retrySec: Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - rec.firstAt)) / 1000)) };
    }
    return { blocked: false, retrySec: 0 };
  }

  function recordAuthFailure(ip) {
    const now = Date.now();
    const rec = rateMap.get(ip);
    if (!rec || now - rec.firstAt > RATE_WINDOW_MS) {
      rateMap.set(ip, { count: 1, firstAt: now });
    } else {
      rec.count += 1;
    }
    if (rateMap.size > 2000) {
      for (const [k, v] of rateMap) {
        if (now - v.firstAt > RATE_WINDOW_MS) rateMap.delete(k);
      }
    }
  }

  function clearAuthFailures(ip) {
    rateMap.delete(ip);
  }

  function countAdmins() {
    return Number(stmtCountAdmins.get()?.c || 0);
  }

  function createUser({ username, password, role = "user", maxSkills = 50 }) {
    const cleanUser = validateUsername(username, { allowAdmin: role === "admin" });
    const pwHash = hashPassword(password);
    const maxS = Math.max(1, Math.min(1000, Number(maxSkills) || 50));
    const nowIso = new Date().toISOString();
    const info = stmtInsertUser.run(cleanUser, pwHash, role, maxS, nowIso);
    return stmtUserById.get(info.lastInsertRowid);
  }

  function createSession(userId, ip) {
    const sid = crypto.randomBytes(32).toString("hex");
    const csrf = crypto.randomBytes(24).toString("hex");
    const now = Date.now();
    stmtInsSession.run(sha256Hex(sid), userId, csrf, String(ip || ""), now, now);
    if (Math.random() < 0.05) {
      try { stmtPruneSessions.run(now - SESSION_TTL_MS); } catch {}
    }
    return { sid, csrf };
  }

  function destroySession(req) {
    const sid = parseCookie(req);
    if (sid) stmtDelSession.run(sha256Hex(sid));
  }

  function isPrincipalStillActive(principal) {
    if (!principal || principal.type === "guest" || principal.type === "admin_token") return true;
    if (principal.type === "api_key" && principal.keyHash) {
      const row = stmtLookupKey.get(principal.keyHash);
      return Boolean(row && row.revoked === 0 && row.disabled === 0);
    }
    if (principal.type === "session" && principal.userId) {
      const u = stmtUserById.get(principal.userId);
      return Boolean(u && u.disabled === 0);
    }
    return false;
  }

  function resolvePrincipal(req) {
    const authHeader = String(req.headers?.authorization || "");
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const queryKey = typeof req.query?.key === "string" ? req.query.key.trim() : "";
    const token = bearer || queryKey;

    if (token) {
      const adminTok = getAdminToken();
      if (adminTok && safeEq(token, adminTok)) {
        return { type: "admin_token", role: "admin", username: "admin", userId: null, isAdmin: true, maxSkills: 1000 };
      }
      if (token.startsWith("skh_")) {
        const keyHash = sha256Hex(token);
        const row = stmtLookupKey.get(keyHash);
        if (!row || row.revoked !== 0 || row.disabled !== 0) {
          return { type: "invalid_key", error: "Invalid, revoked, or disabled API key" };
        }
        const now = Date.now();
        if (!row.last_used_at || now - row.last_used_at > 60_000) {
          try { stmtTouchKey.run(now, row.key_id); } catch {}
        }
        return {
          type: "api_key",
          role: row.role,
          username: row.username,
          userId: row.user_id,
          isAdmin: row.role === "admin",
          maxSkills: row.max_skills,
          keyHash,
        };
      }
      return { type: "invalid_key", error: "Unauthorized token" };
    }

    const sid = parseCookie(req);
    if (sid) {
      const sidHash = sha256Hex(sid);
      const row = stmtGetSession.get(sidHash);
      if (row) {
        const now = Date.now();
        if (row.disabled !== 0 || now - row.last_seen > SESSION_TTL_MS) {
          stmtDelSession.run(sidHash);
          return { type: "revoked_session", error: "Session expired or account disabled" };
        }
        if (now - row.last_seen > 60_000) {
          try { stmtTouchSession.run(now, sidHash); } catch {}
        }
        return {
          type: "session",
          role: row.role,
          username: row.username,
          userId: row.user_id,
          csrf: row.csrf,
          isAdmin: row.role === "admin",
          maxSkills: row.max_skills,
        };
      }
    }

    return { type: "guest", role: "guest", username: null, userId: null, isAdmin: false, maxSkills: 0 };
  }

  function verifyCsrf(req, principal) {
    if (!principal || principal.type !== "session") return true;
    const m = String(req.method || "GET").toUpperCase();
    if (m === "GET" || m === "HEAD" || m === "OPTIONS") return true;
    const provided = String(req.headers?.["x-skills-csrf"] || "");
    return safeEq(provided, principal.csrf);
  }

  function createApiKey(userId, label = "Default MCP Key") {
    const cleanLabel = String(label || "MCP Key").trim().slice(0, 60) || "MCP Key";
    const rawKey = `skh_${crypto.randomBytes(24).toString("base64url")}`;
    const prefix = `${rawKey.slice(0, 10)}...`;
    const keyHash = sha256Hex(rawKey);
    const createdAt = new Date().toISOString();
    const info = stmtInsKey.run(userId, cleanLabel, prefix, keyHash, createdAt);
    return { id: Number(info.lastInsertRowid), label: cleanLabel, key_prefix: prefix, key: rawKey, created_at: createdAt };
  }

  function listApiKeys(userId) {
    return stmtListKeys.all(userId);
  }

  function revokeApiKey(userId, keyId) {
    const info = stmtRevokeKey.run(Number(keyId), userId);
    return info.changes > 0;
  }

  function createInvite({ createdBy, maxUses = 1, expiresHours = 0 }) {
    const code = crypto.randomBytes(6).toString("hex").toUpperCase().replace(/(.{4})(?=.)/g, "$1-");
    const maxU = Math.max(1, Math.min(100, Number(maxUses) || 1));
    const expH = Number(expiresHours) || 0;
    const expiresAt = expH > 0 ? Date.now() + expH * 3600 * 1000 : null;
    const createdAt = new Date().toISOString();
    stmtInsInvite.run(code, createdBy, maxU, expiresAt, createdAt);
    return stmtGetInvite.get(code);
  }

  function listInvites() {
    return stmtListInvites.all();
  }

  function revokeInvite(code) {
    const info = stmtRevokeInvite.run(String(code || "").trim());
    return info.changes > 0;
  }

  function registerWithInvite({ code, username, password }) {
    const cleanCode = String(code || "").trim();
    if (!cleanCode) throw new Error("Invite code is required");
    const cleanUser = validateUsername(username, { allowAdmin: false });
    const pwHash = hashPassword(password);

    db.exec("BEGIN IMMEDIATE");
    try {
      const inv = stmtGetInvite.get(cleanCode);
      if (!inv || inv.revoked !== 0) throw new Error("Invalid or revoked invite code");
      if (inv.expires_at && Date.now() > inv.expires_at) throw new Error("Invite code has expired");
      if (inv.uses >= inv.max_uses) throw new Error("Invite code has reached its max uses");
      if (stmtUserByName.get(cleanUser)) throw new Error("Username already taken");

      const upd = stmtUseInvite.run(cleanCode);
      if (upd.changes !== 1) throw new Error("Invite code already exhausted");
      const info = stmtInsertUser.run(cleanUser, pwHash, "user", 50, new Date().toISOString());
      const user = stmtUserById.get(info.lastInsertRowid);
      db.exec("COMMIT");
      return user;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function authenticate(username, password) {
    const clean = String(username || "").trim().toLowerCase();
    const user = stmtUserByName.get(clean);
    if (!user || !verifyPassword(password, user.password_hash)) return { ok: false, error: "Invalid username or password" };
    if (user.disabled !== 0) return { ok: false, error: "Account is disabled" };
    return { ok: true, user };
  }

  function listUsers() {
    return stmtListUsers.all();
  }

  function updateUser(userId, { disabled, max_skills }) {
    const u = stmtUserById.get(Number(userId));
    if (!u) return null;
    const nextDisabled = disabled !== undefined ? (disabled ? 1 : 0) : u.disabled;
    const nextMax = max_skills !== undefined ? Math.max(1, Math.min(1000, Number(max_skills) || u.max_skills)) : u.max_skills;
    stmtUpdateUser.run(nextDisabled, nextMax, u.id);
    if (nextDisabled === 1) {
      stmtDelUserSessions.run(u.id);
    }
    return stmtUserById.get(u.id);
  }

  function close() {
    try { db.close(); } catch {}
  }

  return {
    db,
    countAdmins,
    createUser,
    createSession,
    destroySession,
    resolvePrincipal,
    isPrincipalStillActive,
    verifyCsrf,
    createApiKey,
    listApiKeys,
    revokeApiKey,
    createInvite,
    listInvites,
    revokeInvite,
    registerWithInvite,
    authenticate,
    listUsers,
    updateUser,
    getUserById: (id) => stmtUserById.get(Number(id)),
    getUserByName: (name) => stmtUserByName.get(String(name || "").toLowerCase()),
    checkRateLimit,
    recordAuthFailure,
    clearAuthFailures,
    logActivity,
    listActivity,
    close,
  };
}
