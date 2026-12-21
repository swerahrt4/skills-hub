import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import YAML from "yaml";

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  ensureSchema(db);
  return db;
}

export function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS skills (
      rowid INTEGER PRIMARY KEY,
      id TEXT UNIQUE NOT NULL,
      plugin TEXT NOT NULL,
      folder TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      dir_path TEXT NOT NULL,
      skill_path TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      summary TEXT NOT NULL,
      domains TEXT NOT NULL DEFAULT '[]',
      triggers TEXT NOT NULL DEFAULT '[]',
      file_globs TEXT NOT NULL DEFAULT '[]',
      priority INTEGER NOT NULL DEFAULT 0,
      hash TEXT NOT NULL,
      canonical_id TEXT NOT NULL,
      active INTEGER NOT NULL,
      size_chars INTEGER NOT NULL,
      line_count INTEGER NOT NULL,
      headings TEXT NOT NULL DEFAULT '[]',
      companions TEXT NOT NULL DEFAULT '[]',
      owner TEXT NOT NULL DEFAULT 'system',
      visibility TEXT NOT NULL DEFAULT 'public',
      auto_match INTEGER NOT NULL DEFAULT 1,
      description_missing INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS skills_fts USING fts5(
      name, description, summary, triggers, domains, headings, body,
      tokenize = "porter unicode61 remove_diacritics 2 tokenchars '#+'"
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS skills_tri USING fts5(
      name, description, headings, body,
      tokenize = 'trigram'
    );
    CREATE TABLE IF NOT EXISTS match_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      session_id TEXT,
      query TEXT,
      files TEXT,
      results TEXT,
      top_score REAL,
      latency_ms REAL
    );
    CREATE TRIGGER IF NOT EXISTS match_logs_cap AFTER INSERT ON match_logs
    BEGIN
      DELETE FROM match_logs WHERE id <= NEW.id - 1000;
    END;
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  const cols = new Set(db.prepare("PRAGMA table_info(skills)").all().map((r) => r.name));
  if (!cols.has("owner")) {
    db.exec("ALTER TABLE skills ADD COLUMN owner TEXT NOT NULL DEFAULT 'system';");
  }
  if (!cols.has("visibility")) {
    db.exec("ALTER TABLE skills ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public';");
  }
  if (!cols.has("auto_match")) {
    db.exec("ALTER TABLE skills ADD COLUMN auto_match INTEGER NOT NULL DEFAULT 1;");
  }
  if (!cols.has("description_missing")) {
    db.exec("ALTER TABLE skills ADD COLUMN description_missing INTEGER NOT NULL DEFAULT 0;");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_skills_scope ON skills(visibility, owner, active);");
}

function toStringArray(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean);
  return [];
}

function fallbackFrontmatter(fmText) {
  const out = {};
  const lines = fmText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    const raw = m[2].trim();
    if (/^[|>][+-]?$/.test(raw)) {
      const buf = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (/^[ \t]+/.test(lines[j])) buf.push(lines[j].trim());
        else if (lines[j].trim() === "") continue;
        else break;
      }
      out[key] = buf.join(" ").trim();
    } else {
      out[key] = raw.replace(/^["']|["']$/g, "");
    }
  }
  return out;
}

export function makeSummary(summary, description, fallbackName) {
  const src = String(summary || "").trim() || String(description || "").trim() || fallbackName;
  const clean = src.replace(/\s+/g, " ").trim();
  const firstSent = summary ? clean : (clean.match(/^.+?[.!?](?=\s|$)/)?.[0] || clean);
  if (firstSent.length <= 140) return firstSent;
  const cut = firstSent.slice(0, 139);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 80 ? cut.slice(0, lastSpace) : cut).trim() + "…";
}

export function parseSkillFile(content, folder, defaultVisibility = "public") {
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const body = fmMatch ? content.slice(fmMatch[0].length) : content;
  let fm = {};
  if (fmMatch) {
    try {
      const parsed = YAML.parse(fmMatch[1]);
      if (parsed && typeof parsed === "object") fm = parsed;
    } catch {
      fm = fallbackFrontmatter(fmMatch[1]);
    }
  }
  const name = String(fm.name || folder).trim();
  const rawDesc = fm.description == null ? "" : String(fm.description).trim();
  const description_missing = rawDesc.length === 0 ? 1 : 0;
  const description = rawDesc || `Skill for ${folder}`;
  const summary = makeSummary(fm.summary, description, name);
  const domains = toStringArray(fm.domains);
  const triggers = toStringArray(fm.triggers);
  const file_globs = toStringArray(fm.file_globs);
  const prioNum = Number(fm.priority);
  const priority = Number.isFinite(prioNum) ? Math.max(-2, Math.min(3, Math.trunc(prioNum))) : 0;
  const rawVis = String(fm.visibility || "").trim().toLowerCase();
  const visibility = rawVis === "private" || rawVis === "public" ? rawVis : defaultVisibility;
  const auto_match = (fm.auto_match === false || String(fm.auto_match).trim().toLowerCase() === "false") ? 0 : 1;
  return { name, description, description_missing, summary, domains, triggers, file_globs, priority, visibility, auto_match, body };
}

export function extractHeadings(content) {
  const lines = content.split(/\r?\n/);
  const headings = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,3})\s+(.+)$/);
    if (m) headings.push([i + 1, m[1].length, m[2].trim()]);
  }
  return headings;
}

function findSkillDirs(dataDir) {
  const dirs = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === "SKILL.md")) {
      dirs.push(dir);
    }
    for (const ent of entries) {
      if (ent.isDirectory() && !ent.name.startsWith(".")) {
        walk(path.join(dir, ent.name));
      }
    }
  }
  walk(dataDir);
  return dirs;
}

function collectCompanions(skillDir, allSkillDirsSet) {
  const out = [];
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (allSkillDirsSet.has(full) || ent.name.startsWith(".")) continue;
        walk(full);
      } else if (ent.isFile()) {
        if (dir === skillDir && ent.name === "SKILL.md") continue;
        out.push(path.relative(skillDir, full).split(path.sep).join("/"));
      }
    }
  }
  walk(skillDir);
  return out.sort();
}

export function loadRouterConfig(configDir) {
  const routerPath = path.join(configDir, "router.json");
  const aliasesPath = path.join(configDir, "aliases.yaml");
  const router = JSON.parse(fs.readFileSync(routerPath, "utf-8"));
  let aliases = [];
  if (fs.existsSync(aliasesPath)) {
    const parsed = YAML.parse(fs.readFileSync(aliasesPath, "utf-8"));
    if (Array.isArray(parsed)) aliases = parsed;
  }
  return { router, aliases };
}

const USER_DIR_RE = /^[a-z0-9_-]{3,24}$/;

export function rebuildIndex({ db, dataDir, pluginsDir, usersDir = null, configDir }) {
  const { router } = loadRouterConfig(configDir);
  const demoteSet = new Set(router.demote_plugins || []);
  const sysDir = pluginsDir || dataDir;
  const items = [];

  function ingestRoot(rootDir, owner, defaultVisibility, idPrefix = "") {
    if (!rootDir || !fs.existsSync(rootDir)) return;
    const skillDirs = findSkillDirs(rootDir);
    const skillDirSet = new Set(skillDirs);
    for (const dirPath of skillDirs) {
      const skillPath = path.join(dirPath, "SKILL.md");
      let content;
      try {
        content = fs.readFileSync(skillPath, "utf-8");
      } catch {
        continue;
      }
      const relLocal = path.relative(rootDir, dirPath).split(path.sep).join("/");
      const parts = relLocal.split("/");
      const plugin = parts[0];
      const folder = parts[parts.length - 1];
      if (!plugin || !folder) continue;
      const active = parts.includes("inactive-skills") ? 0 : 1;
      const hash = crypto.createHash("sha256").update(content).digest("hex");
      const parsed = parseSkillFile(content, folder, defaultVisibility);
      const headings = extractHeadings(content);
      const companions = collectCompanions(dirPath, skillDirSet);
      const lineCount = content.split(/\r?\n/).length;
      const baseId = idPrefix ? `${idPrefix}/${plugin}/${folder}` : `${plugin}/${folder}`;
      const relPath = idPrefix ? `${idPrefix}/${relLocal}` : relLocal;

      items.push({
        baseId,
        id: baseId,
        owner,
        plugin,
        folder,
        rel_path: relPath,
        dir_path: dirPath,
        skill_path: skillPath,
        ...parsed,
        hash,
        canonical_id: "",
        active,
        size_chars: content.length,
        line_count: lineCount,
        headings,
        companions,
        content,
      });
    }
  }

  ingestRoot(sysDir, "system", "public", "");

  if (usersDir && fs.existsSync(usersDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(usersDir, { withFileTypes: true });
    } catch {}
    for (const ent of entries) {
      if (!ent.isDirectory() || !USER_DIR_RE.test(ent.name)) continue;
      ingestRoot(path.join(usersDir, ent.name), ent.name, "private", `@${ent.name}`);
    }
  }

  const cmpCanonical = (a, b) => {
    if (b.active !== a.active) return b.active - a.active;
    const da = demoteSet.has(a.plugin) ? 1 : 0;
    const db_ = demoteSet.has(b.plugin) ? 1 : 0;
    if (da !== db_) return da - db_;
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.rel_path.length !== b.rel_path.length) return a.rel_path.length - b.rel_path.length;
    return a.rel_path.localeCompare(b.rel_path);
  };

  // Resolve baseId collisions first so every skill has a unique id
  const byBaseId = new Map();
  for (const it of items) {
    if (!byBaseId.has(it.baseId)) byBaseId.set(it.baseId, []);
    byBaseId.get(it.baseId).push(it);
  }
  const usedIds = new Set();
  for (const group of byBaseId.values()) {
    group.sort(cmpCanonical);
    group[0].id = group[0].baseId;
    usedIds.add(group[0].id);
    for (let i = 1; i < group.length; i++) {
      let cand = group[i].rel_path;
      if (usedIds.has(cand)) cand = `${group[i].rel_path}#${i}`;
      group[i].id = cand;
      usedIds.add(cand);
    }
  }

  // Content-hash deduplication scoped per owner so user forks never collide with global/other users
  const byOwnerHash = new Map();
  for (const it of items) {
    const key = `${it.owner}:${it.hash}`;
    if (!byOwnerHash.has(key)) byOwnerHash.set(key, []);
    byOwnerHash.get(key).push(it);
  }
  for (const group of byOwnerHash.values()) {
    group.sort(cmpCanonical);
    const winnerId = group[0].id;
    for (const it of group) it.canonical_id = winnerId;
  }

  // Sort deterministically before inserting
  items.sort((a, b) => a.id.localeCompare(b.id));

  const insSkill = db.prepare(`
    INSERT INTO skills (
      rowid, id, plugin, folder, rel_path, dir_path, skill_path,
      name, description, summary, domains, triggers, file_globs,
      priority, hash, canonical_id, active, size_chars, line_count,
      headings, companions, owner, visibility, auto_match, description_missing
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insFts = db.prepare(`
    INSERT INTO skills_fts (rowid, name, description, summary, triggers, domains, headings, body)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  const insTri = db.prepare(`
    INSERT INTO skills_tri (rowid, name, description, headings, body)
    VALUES (?,?,?,?,?)
  `);
  const setMeta = db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`);

  let publicTotal = 0;
  let publicActive = 0;
  let publicMatchable = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM skills; DELETE FROM skills_fts; DELETE FROM skills_tri;");
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const rowid = i + 1;
      const isPub = it.visibility === "public";
      if (isPub) {
        publicTotal++;
        if (it.active) publicActive++;
      }
      insSkill.run(
        rowid, it.id, it.plugin, it.folder, it.rel_path, it.dir_path, it.skill_path,
        it.name, it.description, it.summary,
        JSON.stringify(it.domains), JSON.stringify(it.triggers), JSON.stringify(it.file_globs),
        it.priority, it.hash, it.canonical_id, it.active, it.size_chars, it.line_count,
        JSON.stringify(it.headings), JSON.stringify(it.companions), it.owner, it.visibility,
        it.auto_match, it.description_missing
      );
      if (it.active === 1 && it.canonical_id === it.id && it.auto_match === 1) {
        if (isPub) publicMatchable++;
        const headingsText = it.headings.map((h) => h[2]).join(" ");
        insFts.run(
          rowid, it.name, it.description, it.summary,
          it.triggers.join(" "), it.domains.join(" "), headingsText, it.body
        );
        insTri.run(rowid, it.name, it.description, headingsText, it.body);
      }
    }
    const now = new Date().toISOString();
    setMeta.run("indexed_at", now);
    setMeta.run("total_skills", String(publicTotal));
    setMeta.run("active_skills", String(publicActive));
    setMeta.run("matchable_skills", String(publicMatchable));
    setMeta.run("all_indexed_skills", String(items.length));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return {
    total_skills: publicTotal,
    active_skills: publicActive,
    matchable_skills: publicMatchable,
    all_indexed_skills: items.length,
    indexed_at: new Date().toISOString(),
  };
}

export function startWatcher({ dataDir, pluginsDir, usersDir = null, configDir, onChange, debounceMs = 1500 }) {
  let timer = null;
  const trigger = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try {
        onChange();
      } catch (err) {
        console.error("[watcher] reindex failed:", err.message);
      }
    }, debounceMs);
    timer.unref?.();
  };

  const watchTargets = [[pluginsDir || dataDir, true], [configDir, false]];
  if (usersDir) {
    try { fs.mkdirSync(usersDir, { recursive: true }); } catch {}
    watchTargets.push([usersDir, true]);
  }

  const watchers = [];
  for (const [target, recursive] of watchTargets) {
    try {
      if (!target || !fs.existsSync(target)) continue;
      const w = fs.watch(target, { recursive }, trigger);
      w.on("error", (err) => console.error("[watcher] error:", err.message));
      watchers.push(w);
    } catch (err) {
      console.error("[watcher] init failed:", target, err.message);
    }
  }

  return {
    close() {
      if (timer) clearTimeout(timer);
      for (const w of watchers) {
        try { w.close(); } catch {}
      }
    },
  };
}
