import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { openDb, rebuildIndex, startWatcher } from "./indexer.js";
import { createRouter } from "./router.js";
import { canAccessSkill, createMcpHandler } from "./mcp.js";
import { createAuthService, getClientIp, isLoopbackIp, makeSessionCookie } from "./auth.js";
import { createWorkspaceService, WorkspaceError } from "./workspace.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

export function loadEnvFile(envPath = path.join(ROOT_DIR, ".env")) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf-8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = val;
  }
}

function resolvePaths(opts = {}) {
  const varDir = opts.varDir || (process.env.VAR_DIR ? path.resolve(ROOT_DIR, process.env.VAR_DIR) : path.join(ROOT_DIR, "var"));
  const configDir = opts.configDir || (process.env.CONFIG_DIR ? path.resolve(ROOT_DIR, process.env.CONFIG_DIR) : path.join(ROOT_DIR, "config"));
  const archiveDir = opts.archiveDir || (process.env.ARCHIVE_DIR ? path.resolve(ROOT_DIR, process.env.ARCHIVE_DIR) : path.join(ROOT_DIR, "archive"));
  const publicDir = opts.publicDir || path.join(ROOT_DIR, "public");

  let pluginsDir;
  let usersDir;
  if (opts.dataDir && !opts.pluginsDir) {
    // Backwards-compat for tests passing { dataDir: "/path/to/plugins" }
    pluginsDir = opts.dataDir;
    usersDir = opts.usersDir || null;
  } else {
    const baseData = process.env.DATA_DIR ? path.resolve(ROOT_DIR, process.env.DATA_DIR) : path.join(ROOT_DIR, "data");
    pluginsDir = opts.pluginsDir || process.env.PLUGINS_DIR || path.join(baseData, "plugins");
    usersDir = opts.usersDir !== undefined ? opts.usersDir : (process.env.USERS_DIR || path.join(baseData, "users"));
  }

  const dbPath = opts.dbPath || process.env.DB_PATH || path.join(varDir, "hub.db");
  const authDbPath = opts.authDbPath || process.env.AUTH_DB_PATH || (opts.dbPath ? `${opts.dbPath}.auth.db` : path.join(varDir, "auth.db"));
  return { varDir, configDir, archiveDir, publicDir, pluginsDir, usersDir, dbPath, authDbPath };
}

function etagMatches(headerVal, etag) {
  if (!headerVal) return false;
  const target = String(etag).trim();
  for (const part of String(headerVal).split(",")) {
    let tag = part.trim();
    if (tag === "*") return true;
    if (tag.startsWith("W/")) tag = tag.slice(2).trim();
    if (tag === target) return true;
  }
  return false;
}

export function createServer(opts = {}) {
  const paths = resolvePaths(opts);
  const { configDir, archiveDir, publicDir, pluginsDir, usersDir, dbPath, authDbPath } = paths;
  const registrationMode = String(opts.allowRegistration || process.env.ALLOW_REGISTRATION || "invite").toLowerCase();
  const getAdminToken = () =>
    opts.adminToken !== undefined ? opts.adminToken : (process.env.SKILLS_HUB_ADMIN_TOKEN || "");

  const db = openDb(dbPath);
  const auth = createAuthService({ authDbPath, getAdminToken });
  const rebuild = () => rebuildIndex({ db, pluginsDir, usersDir, configDir });
  const initStats = rebuild();
  const router = createRouter({ db, configDir });
  const mcp = createMcpHandler({ db, router });
  const workspace = createWorkspaceService({
    db,
    pluginsDir,
    usersDir,
    archiveDir,
    onMutate: () => {
      rebuild();
      router.reloadConfig();
    },
  });

  let watcher = null;
  if (opts.watch !== false) {
    watcher = startWatcher({
      pluginsDir,
      usersDir,
      configDir,
      onChange: () => {
        const st = rebuild();
        router.reloadConfig();
        console.log(`[watcher] Reindexed ${st.total_skills} public (${st.all_indexed_skills} total, ${st.matchable_skills} matchable).`);
      },
    });
  }

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "2mb" }));

  // Security headers & transparent gzip for JSON responses > 1 KB
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    const origJson = res.json.bind(res);
    res.json = (body) => {
      if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
      const raw = Buffer.from(JSON.stringify(body), "utf-8");
      const acceptGz = String(req.headers["accept-encoding"] || "").toLowerCase().includes("gzip");
      res.setHeader("Vary", "Accept-Encoding");
      if (acceptGz && raw.length > 1024) {
        const gz = zlib.gzipSync(raw, { level: 5 });
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Content-Length", String(gz.length));
        return res.send(gz);
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Length", String(raw.length));
      return res.send(raw);
    };
    void origJson;
    next();
  });

  // In-memory static asset cache (raw + gzip + ETag)
  const staticCache = new Map();
  function getStaticAsset(filename) {
    const pubReal = fs.existsSync(publicDir) ? fs.realpathSync(publicDir) : publicDir;
    const full = path.resolve(pubReal, filename);
    if (!full.startsWith(pubReal + path.sep) || !fs.existsSync(full)) return null;
    const st = fs.statSync(full);
    if (!st.isFile()) return null;
    let sig = `${Math.trunc(st.mtimeMs)}-${st.size}`;
    let cssTok = "";
    let jsTok = "";
    if (filename === "index.html") {
      const cssPath = path.join(pubReal, "console.css");
      const jsPath = path.join(pubReal, "app.js");
      if (fs.existsSync(cssPath)) cssTok = Math.trunc(fs.statSync(cssPath).mtimeMs).toString(36);
      if (fs.existsSync(jsPath)) jsTok = Math.trunc(fs.statSync(jsPath).mtimeMs).toString(36);
      sig += `-${cssTok}-${jsTok}`;
    }
    const cached = staticCache.get(filename);
    if (cached && cached.sig === sig) return cached;

    let raw = fs.readFileSync(full);
    if (filename === "index.html" && (cssTok || jsTok)) {
      let html = raw.toString("utf-8");
      if (cssTok) html = html.replaceAll('href="./console.css"', `href="./console.css?v=${cssTok}"`);
      if (jsTok) {
        html = html.replaceAll('href="./app.js"', `href="./app.js?v=${jsTok}"`);
        html = html.replaceAll('src="./app.js"', `src="./app.js?v=${jsTok}"`);
      }
      raw = Buffer.from(html, "utf-8");
    }
    const entry = {
      sig,
      raw,
      gz: zlib.gzipSync(raw, { level: 6 }),
      etag: `"${sig}"`,
      ctype: MIME_TYPES[path.extname(filename)] || "application/octet-stream",
    };
    staticCache.set(filename, entry);
    return entry;
  }

  function serveStatic(req, res, filename) {
    const asset = getStaticAsset(filename);
    if (!asset) return res.status(404).type("text/plain").send("Not found");
    const cc = filename === "index.html" ? "no-cache" : "public, max-age=3600";
    res.setHeader("Cache-Control", cc);
    res.setHeader("ETag", asset.etag);
    res.setHeader("Vary", "Accept-Encoding");
    if (etagMatches(req.headers["if-none-match"], asset.etag)) {
      return res.status(304).end();
    }
    const acceptGz = String(req.headers["accept-encoding"] || "").toLowerCase().includes("gzip");
    const useGz = acceptGz && asset.gz.length < asset.raw.length;
    const buf = useGz ? asset.gz : asset.raw;
    res.setHeader("Content-Type", asset.ctype);
    if (useGz) res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Content-Length", String(buf.length));
    return res.status(200).send(buf);
  }

  // Static UI routes (subpath-safe relative assets)
  app.get(["/", "/index.html"], (req, res) => serveStatic(req, res, "index.html"));
  app.get("/console.css", (req, res) => serveStatic(req, res, "console.css"));
  app.get("/app.js", (req, res) => serveStatic(req, res, "app.js"));
  app.get("/favicon.ico", (req, res) => {
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.status(204).end();
  });

  // Prepared statements on hub.db
  const stmtMeta = db.prepare("SELECT key, value FROM meta");
  const stmtSkillsList = db.prepare(`
    SELECT id, name, plugin, folder, description, active, canonical_id, owner, visibility, auto_match, description_missing
    FROM skills
    ORDER BY id ASC
  `);
  const stmtSkillOne = db.prepare(`
    SELECT id, name, plugin, folder, description, owner, visibility, auto_match, description_missing, companions, skill_path AS skillPath, dir_path AS dirPath
    FROM skills
    WHERE plugin = ? AND folder = ? AND owner = 'system'
    ORDER BY active DESC, (canonical_id = id) DESC, length(rel_path) ASC
    LIMIT 1
  `);
  const stmtSkillById = db.prepare(`
    SELECT id, name, plugin, folder, description, owner, visibility, auto_match, description_missing, companions, skill_path AS skillPath, dir_path AS dirPath
    FROM skills WHERE id = ?
  `);
  const stmtRawSkillById = db.prepare("SELECT * FROM skills WHERE id = ?");
  const stmtOwnerCounts = db.prepare("SELECT owner, COUNT(*) AS cnt FROM skills GROUP BY owner");

  function attachPrincipal(req, res, next) {
    const principal = auth.resolvePrincipal(req);
    if (principal.type === "invalid_key") {
      return res.status(401).json({ error: principal.error || "Unauthorized" });
    }
    if (principal.type === "revoked_session") {
      res.setHeader("Set-Cookie", makeSessionCookie(req, "", true));
      return res.status(401).json({ error: principal.error || "Session expired or account disabled" });
    }
    req.principal = principal;
    next();
  }

  function requireUser(req, res, next) {
    const p = req.principal;
    if (!p || p.type === "guest" || !p.username) {
      return res.status(401).json({ error: "Sign in required" });
    }
    if (!auth.verifyCsrf(req, p)) {
      return res.status(403).json({ error: "Invalid or missing CSRF token" });
    }
    next();
  }

  function requireAdmin(req, res, next) {
    const hasAdmin = Boolean(getAdminToken()) || auth.countAdmins() > 0;
    if (!hasAdmin) {
      return res.status(503).json({ error: "Admin token not configured" });
    }
    const p = auth.resolvePrincipal(req);
    if (p.type === "revoked_session") {
      res.setHeader("Set-Cookie", makeSessionCookie(req, "", true));
      return res.status(401).json({ error: "Session expired or account disabled" });
    }
    if (p.type === "invalid_key" || !p.isAdmin) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    if (!auth.verifyCsrf(req, p)) {
      return res.status(403).json({ error: "Invalid or missing CSRF token" });
    }
    req.principal = p;
    next();
  }

  function formatSkillDetail(target, req, principal) {
    const content = fs.readFileSync(target.skillPath, "utf-8");
    const isDirectLoopback =
      isLoopbackIp(req.socket?.remoteAddress) &&
      !req.headers["x-forwarded-for"] &&
      !req.headers["cf-connecting-ip"];
    const includePaths = isDirectLoopback || Boolean(principal?.isAdmin);
    const out = {
      id: target.id,
      name: target.name,
      plugin: target.plugin,
      folder: target.folder,
      owner: target.owner,
      visibility: target.visibility,
      auto_match: target.auto_match !== 0,
      description_missing: target.description_missing === 1,
      description: target.description,
      companions: JSON.parse(target.companions || "[]"),
      content,
    };
    if (includePaths) {
      out.skillPath = target.skillPath;
      out.dirPath = target.dirPath;
    }
    return out;
  }

  function handleWorkspaceError(res, err) {
    if (err instanceof WorkspaceError) return res.status(err.status).json({ error: err.message });
    return res.status(400).json({ error: err?.message || "Operation failed" });
  }

  // ---------------- Public Health & Auth ----------------
  app.get("/api/health", (req, res) => {
    const meta = Object.fromEntries(stmtMeta.all().map((r) => [r.key, r.value]));
    res.json({
      status: "ok",
      version: "3.0.0",
      total_skills: Number(meta.total_skills || 0),
      matchable: Number(meta.matchable_skills || 0),
      indexed_at: meta.indexed_at || initStats.indexed_at,
      setup_required: auth.countAdmins() === 0 && !getAdminToken(),
    });
  });

  app.get("/api/auth/status", (req, res) => {
    const p = auth.resolvePrincipal(req);
    if (p.type === "revoked_session") {
      res.setHeader("Set-Cookie", makeSessionCookie(req, "", true));
    }
    const authenticated = p.type === "session" || p.type === "api_key" || p.type === "admin_token";
    res.json({
      authenticated,
      user: authenticated
        ? { id: p.userId, username: p.username, role: p.role, max_skills: p.maxSkills }
        : null,
      csrf: p.type === "session" ? p.csrf : "",
      setupRequired: auth.countAdmins() === 0 && !getAdminToken(),
      registrationMode,
      host: os.hostname(),
      version: "3.0.0",
    });
  });

  app.post("/api/auth/setup", (req, res) => {
    const ip = getClientIp(req);
    const rl = auth.checkRateLimit(ip);
    if (rl.blocked) {
      res.setHeader("Retry-After", String(rl.retrySec));
      return res.status(429).json({ error: `Too many attempts. Retry in ${rl.retrySec}s.` });
    }
    if (auth.countAdmins() > 0 || getAdminToken()) {
      auth.recordAuthFailure(ip);
      return res.status(403).json({ error: "Initial admin setup is already completed" });
    }
    const { username, password } = req.body || {};
    try {
      const user = auth.createUser({ username: username || "admin", password, role: "admin", maxSkills: 500 });
      const { sid, csrf } = auth.createSession(user.id, ip);
      auth.clearAuthFailures(ip);
      auth.logActivity(user.username, "auth.setup", user.username, true, "Initial admin created");
      res.setHeader("Set-Cookie", makeSessionCookie(req, sid, false));
      return res.status(201).json({
        ok: true,
        user: { id: user.id, username: user.username, role: user.role, max_skills: user.max_skills },
        csrf,
      });
    } catch (err) {
      auth.recordAuthFailure(ip);
      return res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/auth/register", (req, res) => {
    const ip = getClientIp(req);
    const rl = auth.checkRateLimit(ip);
    if (rl.blocked) {
      res.setHeader("Retry-After", String(rl.retrySec));
      return res.status(429).json({ error: `Too many attempts. Retry in ${rl.retrySec}s.` });
    }
    if (registrationMode !== "invite") {
      return res.status(403).json({ error: "Registration is closed" });
    }
    const { code, username, password } = req.body || {};
    try {
      const user = auth.registerWithInvite({ code, username, password });
      const { sid, csrf } = auth.createSession(user.id, ip);
      auth.clearAuthFailures(ip);
      auth.logActivity(user.username, "auth.register", user.username, true, "Registered with invite");
      res.setHeader("Set-Cookie", makeSessionCookie(req, sid, false));
      return res.status(201).json({
        ok: true,
        user: { id: user.id, username: user.username, role: user.role, max_skills: user.max_skills },
        csrf,
      });
    } catch (err) {
      auth.recordAuthFailure(ip);
      auth.logActivity(String(username || "guest"), "auth.register", String(username || "-"), false, err.message);
      return res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/auth/login", (req, res) => {
    const ip = getClientIp(req);
    const rl = auth.checkRateLimit(ip);
    if (rl.blocked) {
      res.setHeader("Retry-After", String(rl.retrySec));
      return res.status(429).json({ error: `Too many failed attempts. Retry in ${rl.retrySec}s.` });
    }
    const { username, password } = req.body || {};
    const check = auth.authenticate(username, password);
    if (!check.ok) {
      auth.recordAuthFailure(ip);
      auth.logActivity(String(username || "guest"), "auth.login", String(username || "-"), false, check.error);
      return res.status(401).json({ error: check.error });
    }
    auth.clearAuthFailures(ip);
    const { sid, csrf } = auth.createSession(check.user.id, ip);
    auth.logActivity(check.user.username, "auth.login", check.user.username, true, "Signed in");
    res.setHeader("Set-Cookie", makeSessionCookie(req, sid, false));
    return res.json({
      ok: true,
      user: { id: check.user.id, username: check.user.username, role: check.user.role, max_skills: check.user.max_skills },
      csrf,
    });
  });

  app.post("/api/auth/logout", (req, res) => {
    const p = auth.resolvePrincipal(req);
    if (p.type === "session" && !auth.verifyCsrf(req, p)) {
      return res.status(403).json({ error: "Invalid or missing CSRF token" });
    }
    auth.destroySession(req);
    if (p.username) auth.logActivity(p.username, "auth.logout", p.username, true, "Signed out");
    res.setHeader("Set-Cookie", makeSessionCookie(req, "", true));
    return res.json({ ok: true });
  });

  // ---------------- Scoped Skills Discovery & Reading ----------------
  app.get("/api/skills", attachPrincipal, (req, res) => {
    const q = String(req.query.q || "").toLowerCase();
    const cat = String(req.query.category || "").toLowerCase();
    const scope = String(req.query.scope || "").toLowerCase();
    const includeAll = req.query.all === "1" || req.query.all === "true";
    const principal = req.principal;

    let results = stmtSkillsList.all().filter((s) => canAccessSkill(s, principal));
    if (!includeAll) {
      results = results.filter((s) => s.active === 1 && s.canonical_id === s.id);
    }
    if (scope === "public") {
      results = results.filter((s) => s.visibility === "public");
    } else if (scope === "private" || scope === "mine") {
      results = principal.username
        ? results.filter((s) => s.owner === principal.username && (scope === "mine" || s.visibility === "private"))
        : [];
    }
    if (cat) results = results.filter((s) => s.plugin.toLowerCase().includes(cat));
    if (q) {
      results = results.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          s.folder.toLowerCase().includes(q) ||
          s.id.toLowerCase().includes(q)
      );
    }
    res.json({
      count: results.length,
      skills: results.map((s) => ({
        id: s.id,
        name: s.name,
        plugin: s.plugin,
        folder: s.folder,
        owner: s.owner,
        visibility: s.visibility,
        auto_match: s.auto_match !== 0,
        description_missing: s.description_missing === 1,
        description: s.description,
      })),
    });
  });

  // Companion routes (registered BEFORE /:plugin/:skill so Express never mismatches)
  function serveCompanion(req, res, skillId, relPath) {
    const raw = stmtRawSkillById.get(skillId);
    if (!raw || !canAccessSkill(raw, req.principal)) {
      return res.status(404).json({ error: "Skill not found" });
    }
    const out = mcp.readCompanionFile(raw, relPath, { maxChars: 256 * 1024 });
    if (out.error) {
      const code = out.error.includes("denied") || out.error.includes("not allowed") ? 403 : 404;
      return res.status(code).json({ error: out.error });
    }
    return res.json({ id: raw.id, path: relPath, size: out.size, content: out.text });
  }

  app.get("/api/skills/companion", attachPrincipal, (req, res) => {
    const id = String(req.query.id || "").trim();
    const rel = String(req.query.path || "").trim();
    if (!id || !rel) return res.status(400).json({ error: "id and path query params are required" });
    return serveCompanion(req, res, id, rel);
  });

  app.get("/api/skills/@:owner/:plugin/:skill/companion", attachPrincipal, (req, res) => {
    const rel = String(req.query.path || "").trim();
    if (!rel) return res.status(400).json({ error: "path query param is required" });
    return serveCompanion(req, res, `@${req.params.owner}/${req.params.plugin}/${req.params.skill}`, rel);
  });

  app.get("/api/skills/:plugin/:skill/companion", attachPrincipal, (req, res) => {
    const rel = String(req.query.path || "").trim();
    if (!rel) return res.status(400).json({ error: "path query param is required" });
    return serveCompanion(req, res, `${req.params.plugin}/${req.params.skill}`, rel);
  });

  app.get("/api/skills/@:owner/:plugin/:skill", attachPrincipal, (req, res) => {
    const id = `@${req.params.owner}/${req.params.plugin}/${req.params.skill}`;
    const target = stmtSkillById.get(id);
    if (!target || !canAccessSkill(target, req.principal)) {
      return res.status(404).json({ error: "Skill not found" });
    }
    return res.json(formatSkillDetail(target, req, req.principal));
  });

  app.get("/api/skills/:plugin/:skill", attachPrincipal, (req, res) => {
    const { plugin, skill } = req.params;
    const target = stmtSkillById.get(`${plugin}/${skill}`) || stmtSkillOne.get(plugin, skill);
    if (!target || !canAccessSkill(target, req.principal)) {
      return res.status(404).json({ error: "Skill not found" });
    }
    return res.json(formatSkillDetail(target, req, req.principal));
  });

  app.post("/api/match", attachPrincipal, (req, res) => {
    const { task, files, limit, min_score, session_id } = req.body || {};
    if (typeof task !== "string") {
      return res.status(400).json({ error: "task (string) is required" });
    }
    const debug = req.query.debug === "1" || req.query.debug === "true";
    const out = router.match({
      task,
      files,
      limit,
      minScore: min_score,
      sessionId: session_id,
      debug,
      owner: req.principal.username || null,
    });
    res.json(debug ? { results: out.results, debug: out.debug } : { results: out.results });
  });

  // ---------------- User Workspace & Personal API Keys ----------------
  app.get("/api/workspace/skills", attachPrincipal, requireUser, (req, res) => {
    const skills = workspace.listUserSkills(req.principal.username);
    res.json({
      owner: req.principal.username,
      count: skills.length,
      max_skills: req.principal.maxSkills,
      skills,
    });
  });

  app.post("/api/workspace/skills", attachPrincipal, requireUser, (req, res) => {
    const { plugin, skill, content, visibility } = req.body || {};
    try {
      const out = workspace.createUserSkill({
        username: req.principal.username,
        maxSkills: req.principal.maxSkills,
        plugin,
        skill,
        content,
        visibility: visibility === "public" ? "public" : "private",
      });
      auth.logActivity(req.principal.username, "skill.create", out.id, true, out.visibility);
      res.status(201).json(out);
    } catch (err) {
      auth.logActivity(req.principal.username, "skill.create", `${plugin || "?"}/${skill || "?"}`, false, err.message);
      handleWorkspaceError(res, err);
    }
  });

  app.put("/api/workspace/skills/:plugin/:skill", attachPrincipal, requireUser, (req, res) => {
    const { plugin, skill } = req.params;
    const { content, visibility } = req.body || {};
    try {
      const out = workspace.updateUserSkill({
        username: req.principal.username,
        plugin,
        skill,
        content,
        visibility,
      });
      auth.logActivity(req.principal.username, "skill.update", out.id, true, out.backup || "");
      res.json(out);
    } catch (err) {
      auth.logActivity(req.principal.username, "skill.update", `${plugin}/${skill}`, false, err.message);
      handleWorkspaceError(res, err);
    }
  });

  app.patch("/api/workspace/skills/:plugin/:skill/visibility", attachPrincipal, requireUser, (req, res) => {
    const { plugin, skill } = req.params;
    const { visibility } = req.body || {};
    try {
      const out = workspace.setUserSkillVisibility({
        username: req.principal.username,
        plugin,
        skill,
        visibility,
      });
      auth.logActivity(req.principal.username, "skill.visibility", out.id, true, visibility);
      res.json(out);
    } catch (err) {
      handleWorkspaceError(res, err);
    }
  });

  app.delete("/api/workspace/skills/:plugin/:skill", attachPrincipal, requireUser, (req, res) => {
    const { plugin, skill } = req.params;
    try {
      const out = workspace.deleteUserSkill({ username: req.principal.username, plugin, skill });
      auth.logActivity(req.principal.username, "skill.delete", out.id, true, out.archivedTo);
      res.json(out);
    } catch (err) {
      auth.logActivity(req.principal.username, "skill.delete", `${plugin}/${skill}`, false, err.message);
      handleWorkspaceError(res, err);
    }
  });

  app.post("/api/workspace/fork", attachPrincipal, requireUser, (req, res) => {
    const { skill_id, plugin, skill } = req.body || {};
    const source = stmtRawSkillById.get(String(skill_id || ""));
    if (!source || !canAccessSkill(source, req.principal)) {
      return res.status(404).json({ error: "Source skill not found" });
    }
    try {
      const out = workspace.forkSkillToUser({
        sourceSkill: source,
        username: req.principal.username,
        maxSkills: req.principal.maxSkills,
        targetPlugin: plugin || source.plugin,
        targetSkill: skill || source.folder,
      });
      auth.logActivity(req.principal.username, "skill.fork", out.id, true, `from=${source.id}`);
      res.status(201).json(out);
    } catch (err) {
      handleWorkspaceError(res, err);
    }
  });

  app.get("/api/workspace/export", attachPrincipal, requireUser, (req, res) => {
    const pack = workspace.exportUserPack(req.principal.username);
    res.setHeader("Content-Disposition", `attachment; filename="skills-pack-${req.principal.username}.json"`);
    res.json(pack);
  });

  app.post("/api/workspace/import", attachPrincipal, requireUser, (req, res) => {
    const body = req.body || {};
    const items = Array.isArray(body.skills)
      ? body.skills
      : (body.plugin && body.content ? [body] : null);
    try {
      const out = workspace.importUserPack({
        username: req.principal.username,
        maxSkills: req.principal.maxSkills,
        items,
      });
      auth.logActivity(req.principal.username, "skill.import", req.principal.username, true, `${out.count} skills`);
      res.status(201).json(out);
    } catch (err) {
      auth.logActivity(req.principal.username, "skill.import", req.principal.username, false, err.message);
      handleWorkspaceError(res, err);
    }
  });

  app.get("/api/keys", attachPrincipal, requireUser, (req, res) => {
    if (!req.principal.userId) return res.json({ keys: [] });
    res.json({ keys: auth.listApiKeys(req.principal.userId) });
  });

  app.post("/api/keys", attachPrincipal, requireUser, (req, res) => {
    if (!req.principal.userId) return res.status(400).json({ error: "Keys require a user account" });
    const created = auth.createApiKey(req.principal.userId, req.body?.label);
    auth.logActivity(req.principal.username, "key.create", created.key_prefix, true, created.label);
    res.status(201).json(created);
  });

  app.delete("/api/keys/:id", attachPrincipal, requireUser, (req, res) => {
    if (!req.principal.userId) return res.status(400).json({ error: "Keys require a user account" });
    const ok = auth.revokeApiKey(req.principal.userId, req.params.id);
    if (!ok) return res.status(404).json({ error: "Key not found" });
    auth.logActivity(req.principal.username, "key.revoke", `key#${req.params.id}`, true);
    res.json({ ok: true });
  });

  // ---------------- Admin Routes ----------------
  app.post("/api/reindex", requireAdmin, (req, res) => {
    const t0 = performance.now();
    const st = rebuild();
    router.reloadConfig();
    auth.logActivity(req.principal.username, "admin.reindex", "hub.db", true, `${st.total_skills} public / ${st.all_indexed_skills} total`);
    res.json({ status: "ok", ...st, duration_ms: +(performance.now() - t0).toFixed(2) });
  });

  app.get("/api/logs", requireAdmin, (req, res) => {
    const kind = req.query.kind ? String(req.query.kind) : null;
    const lim = Math.max(1, Math.min(500, Number(req.query.limit) || 50));
    const rows = kind
      ? db.prepare("SELECT * FROM match_logs WHERE kind = ? ORDER BY id DESC LIMIT ?").all(kind, lim)
      : db.prepare("SELECT * FROM match_logs ORDER BY id DESC LIMIT ?").all(lim);
    res.json({ count: rows.length, logs: rows });
  });

  app.get("/api/admin/activity", requireAdmin, (req, res) => {
    const lim = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    res.json({ items: auth.listActivity(lim) });
  });

  app.get("/api/admin/users", requireAdmin, (req, res) => {
    const counts = Object.fromEntries(stmtOwnerCounts.all().map((r) => [r.owner, r.cnt]));
    const users = auth.listUsers().map((u) => ({ ...u, skill_count: counts[u.username] || 0 }));
    res.json({ users });
  });

  app.patch("/api/admin/users/:id", requireAdmin, (req, res) => {
    const targetId = Number(req.params.id);
    if (req.principal.userId && targetId === req.principal.userId && req.body?.disabled) {
      return res.status(400).json({ error: "Cannot disable your own active admin account" });
    }
    const updated = auth.updateUser(targetId, {
      disabled: req.body?.disabled,
      max_skills: req.body?.max_skills,
    });
    if (!updated) return res.status(404).json({ error: "User not found" });
    auth.logActivity(req.principal.username, "admin.user_update", updated.username, true, `disabled=${updated.disabled} max=${updated.max_skills}`);
    res.json({ ok: true, user: { id: updated.id, username: updated.username, role: updated.role, disabled: updated.disabled, max_skills: updated.max_skills } });
  });

  app.get("/api/admin/invites", requireAdmin, (req, res) => {
    res.json({ invites: auth.listInvites() });
  });

  app.post("/api/admin/invites", requireAdmin, (req, res) => {
    const inv = auth.createInvite({
      createdBy: req.principal.username,
      maxUses: req.body?.max_uses,
      expiresHours: req.body?.expires_hours,
    });
    auth.logActivity(req.principal.username, "admin.invite_create", inv.code, true, `max_uses=${inv.max_uses}`);
    res.status(201).json({ ok: true, invite: inv });
  });

  app.delete("/api/admin/invites/:code", requireAdmin, (req, res) => {
    const ok = auth.revokeInvite(req.params.code);
    if (!ok) return res.status(404).json({ error: "Invite not found" });
    auth.logActivity(req.principal.username, "admin.invite_revoke", req.params.code, true);
    res.json({ ok: true });
  });

  app.post("/api/admin/global/skills", requireAdmin, (req, res) => {
    const { plugin, skill, content } = req.body || {};
    try {
      const out = workspace.createGlobalSkill({ plugin, skill, content });
      auth.logActivity(req.principal.username, "admin.skill_create", out.id, true);
      res.status(201).json(out);
    } catch (err) {
      handleWorkspaceError(res, err);
    }
  });

  app.put("/api/admin/global/skills/:plugin/:skill", requireAdmin, (req, res) => {
    const { plugin, skill } = req.params;
    try {
      const out = workspace.updateGlobalSkill({ plugin, skill, content: req.body?.content });
      auth.logActivity(req.principal.username, "admin.skill_update", out.id, true, out.backup || "");
      res.json(out);
    } catch (err) {
      handleWorkspaceError(res, err);
    }
  });

  app.delete("/api/admin/global/skills/:plugin/:skill", requireAdmin, (req, res) => {
    const { plugin, skill } = req.params;
    try {
      const out = workspace.deleteGlobalSkill({ plugin, skill });
      auth.logActivity(req.principal.username, "admin.skill_delete", out.id, true, out.archivedTo);
      res.json(out);
    } catch (err) {
      handleWorkspaceError(res, err);
    }
  });

  // ---------------- MCP Streamable HTTP + Legacy SSE ----------------
  app.use("/mcp", (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });

  app.get("/mcp", (req, res) => {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method Not Allowed; use POST /mcp or GET /sse" });
  });

  app.delete("/mcp", (req, res) => {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method Not Allowed; stateless server" });
  });

  app.post("/mcp", attachPrincipal, async (req, res) => {
    const rpcMethod = Array.isArray(req.body) ? req.body.map((x) => x?.method).join(",") : req.body?.method;
    const toolName = req.body?.params?.name ? ` (${req.body.params.name})` : "";
    const actor = req.principal.username ? `@${req.principal.username}` : "guest";
    console.log(`[mcp] POST ${rpcMethod || "-"}${toolName} actor=${actor}`);
    const response = await mcp.handleRequest(req.body, req.principal);
    if (response === null) return res.status(202).end();
    res.json(response);
  });

  let sseClients = [];
  app.get("/sse", attachPrincipal, (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Access-Control-Allow-Origin", "*");

    const clientId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    res.write(`event: endpoint\ndata: /message?clientId=${clientId}\n\n`);
    const keepalive = setInterval(() => {
      try { res.write(": keepalive\n\n"); } catch {}
    }, 25000);
    keepalive.unref?.();

    sseClients.push({ id: clientId, res, keepalive, principal: req.principal });
    req.on("close", () => {
      clearInterval(keepalive);
      sseClients = sseClients.filter((c) => c.id !== clientId);
    });
  });

  app.post("/message", async (req, res) => {
    const clientId = req.query.clientId;
    const client = sseClients.find((c) => c.id === clientId);
    let principal = auth.resolvePrincipal(req);
    if (principal.type === "invalid_key" || principal.type === "revoked_session") {
      return res.status(401).json({ error: principal.error || "Unauthorized" });
    }
    if (principal.type === "guest" && client?.principal && client.principal.type !== "guest") {
      if (!auth.isPrincipalStillActive(client.principal)) {
        return res.status(401).json({ error: "API key revoked or account disabled" });
      }
      principal = client.principal;
    }
    const response = await mcp.handleRequest(req.body, principal);
    if (response && client) {
      client.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
    }
    res.status(response === null ? 202 : 200).json({ status: "accepted" });
  });

  function close() {
    watcher?.close();
    for (const c of sseClients) clearInterval(c.keepalive);
    sseClients = [];
    auth.close();
    try { db.close(); } catch {}
  }

  return { app, db, auth, indexer: { rebuild }, router, mcp, workspace, close, initStats, paths };
}

const selfPath = fileURLToPath(import.meta.url);
const isMain =
  (process.argv[1] && path.resolve(process.argv[1]) === selfPath) ||
  (process.env.pm_exec_path && path.resolve(process.env.pm_exec_path) === selfPath);
if (isMain) {
  loadEnvFile();
  const port = Number(process.env.PORT || 3210);
  const host = process.env.HOST || "0.0.0.0";
  const srv = createServer();
  const httpServer = srv.app.listen(port, host, () => {
    const st = srv.initStats;
    console.log(`Skills Hub v3.0.0 listening on http://${host}:${port} (${st.total_skills} public, ${st.all_indexed_skills} total, ${st.matchable_skills} matchable)`);
  });
  httpServer.keepAliveTimeout = 15000;
  const shutdown = () => {
    httpServer.close(() => {
      srv.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
