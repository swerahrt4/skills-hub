import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { scanSkillSafety, hasMissingDescription } from "./safety.js";

export const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const MAX_SKILL_BYTES = 256 * 1024;
const MAX_FORK_TOTAL_BYTES = 1024 * 1024;
const MAX_IMPORT_ITEMS = 100;

export class WorkspaceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function validateSlug(val, label = "slug") {
  const s = String(val || "").trim();
  if (!SLUG_RE.test(s) || s.includes("..") || s.includes("/") || s.includes("\\")) {
    throw new WorkspaceError(400, `Invalid ${label}: use 1-64 chars (a-z, 0-9, ., _, -)`);
  }
  return s;
}

export function assertInsideReal(rootDir, targetPath) {
  fs.mkdirSync(rootDir, { recursive: true });
  const rootReal = fs.realpathSync(rootDir);
  const resolved = path.resolve(targetPath);
  if (resolved !== rootReal && !resolved.startsWith(rootReal + path.sep)) {
    throw new WorkspaceError(403, "Path traversal denied");
  }
  // Walk up to deepest existing ancestor and verify realpath containment (blocks symlink escape)
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const probeReal = fs.realpathSync(probe);
    if (probeReal !== rootReal && !probeReal.startsWith(rootReal + path.sep)) {
      throw new WorkspaceError(403, "Symlink escape denied");
    }
  }
  return { rootReal, resolved };
}

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp.${path.basename(filePath)}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, content, "utf-8");
  fs.renameSync(tmp, filePath);
}

export function tsTag() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

export function setFrontmatterVisibility(content, visibility) {
  const vis = visibility === "public" ? "public" : "private";
  const text = String(content || "");
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const fmBody = fmMatch[1];
    const rest = text.slice(fmMatch[0].length);
    const hasVis = /^visibility\s*:/m.test(fmBody);
    const updatedFm = hasVis
      ? fmBody.replace(/^visibility\s*:.*$/m, `visibility: ${vis}`)
      : `${fmBody.replace(/\s*$/, "")}\nvisibility: ${vis}`;
    return `---\n${updatedFm}\n---${rest}`;
  }
  return `---\nvisibility: ${vis}\n---\n\n${text}`;
}

export function validateSkillContent(content) {
  if (typeof content !== "string" || !content.trim()) {
    throw new WorkspaceError(400, "Skill markdown content is required");
  }
  if (Buffer.byteLength(content, "utf-8") > MAX_SKILL_BYTES) {
    throw new WorkspaceError(413, `Skill content exceeds ${MAX_SKILL_BYTES / 1024} KB limit`);
  }
  return content;
}

export function createWorkspaceService({ db, pluginsDir, usersDir, archiveDir, onMutate }) {
  const stmtCountOwner = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE owner = ?");
  const stmtOwnerSkills = db.prepare(`
    SELECT id, plugin, folder, name, description, visibility, size_chars, line_count, skill_path, companions, auto_match, description_missing
    FROM skills WHERE owner = ? ORDER BY plugin ASC, folder ASC
  `);

  function countOwnerSkills(username) {
    return Number(stmtCountOwner.get(username)?.c || 0);
  }

  function userRootDir(username) {
    if (!usersDir) throw new WorkspaceError(503, "User workspaces are not enabled");
    const root = path.join(usersDir, username);
    assertInsideReal(usersDir, root);
    return root;
  }

  function resolveUserSkillDir(username, plugin, skill) {
    const p = validateSlug(plugin, "plugin");
    const s = validateSlug(skill, "skill");
    const userRoot = userRootDir(username);
    const skillDir = path.join(userRoot, p, "skills", s);
    assertInsideReal(userRoot, skillDir);
    return { p, s, userRoot, skillDir, skillFile: path.join(skillDir, "SKILL.md") };
  }

  function backupFile(srcFile, subDir, label) {
    if (!fs.existsSync(srcFile)) return null;
    const dstDir = path.join(archiveDir, subDir);
    fs.mkdirSync(dstDir, { recursive: true });
    const name = `${tsTag()}_${label}.SKILL.md.bak`;
    fs.copyFileSync(srcFile, path.join(dstDir, name));
    return name;
  }

  function listUserSkills(username) {
    return stmtOwnerSkills.all(username).map((r) => ({
      id: r.id,
      plugin: r.plugin,
      folder: r.folder,
      name: r.name,
      description: r.description,
      visibility: r.visibility,
      size_chars: r.size_chars,
      line_count: r.line_count,
      companions: JSON.parse(r.companions || "[]"),
      auto_match: r.auto_match !== 0,
      description_missing: r.description_missing === 1,
    }));
  }

  function createUserSkill({ username, maxSkills, plugin, skill, content, visibility = "private" }) {
    const body = setFrontmatterVisibility(validateSkillContent(content), visibility);
    validateSkillContent(body);
    const { p, s, skillFile } = resolveUserSkillDir(username, plugin, skill);
    if (fs.existsSync(skillFile)) {
      throw new WorkspaceError(409, `Skill '@${username}/${p}/${s}' already exists`);
    }
    const current = countOwnerSkills(username);
    if (current + 1 > maxSkills) {
      throw new WorkspaceError(403, `Skill quota exceeded (${current}/${maxSkills})`);
    }
    const warnings = scanSkillSafety(body);
    const description_missing = hasMissingDescription(body);
    atomicWriteFile(skillFile, body);
    onMutate();
    return {
      ok: true,
      id: `@${username}/${p}/${s}`,
      plugin: p,
      skill: s,
      visibility: visibility === "public" ? "public" : "private",
      description_missing,
      warnings,
    };
  }

  function updateUserSkill({ username, plugin, skill, content, visibility }) {
    let body = validateSkillContent(content);
    if (visibility === "public" || visibility === "private") {
      body = setFrontmatterVisibility(body, visibility);
      validateSkillContent(body);
    }
    const { p, s, skillFile } = resolveUserSkillDir(username, plugin, skill);
    if (!fs.existsSync(skillFile)) {
      throw new WorkspaceError(404, `Skill '@${username}/${p}/${s}' not found`);
    }
    const backup = backupFile(skillFile, path.join("users", username), `${p}_${s}`);
    const warnings = scanSkillSafety(body);
    const description_missing = hasMissingDescription(body);
    atomicWriteFile(skillFile, body);
    onMutate();
    return { ok: true, id: `@${username}/${p}/${s}`, backup, description_missing, warnings };
  }

  function setUserSkillVisibility({ username, plugin, skill, visibility }) {
    if (visibility !== "public" && visibility !== "private") {
      throw new WorkspaceError(400, "visibility must be 'public' or 'private'");
    }
    const { p, s, skillFile } = resolveUserSkillDir(username, plugin, skill);
    if (!fs.existsSync(skillFile)) {
      throw new WorkspaceError(404, `Skill '@${username}/${p}/${s}' not found`);
    }
    const existing = fs.readFileSync(skillFile, "utf-8");
    const updated = setFrontmatterVisibility(existing, visibility);
    atomicWriteFile(skillFile, updated);
    onMutate();
    return { ok: true, id: `@${username}/${p}/${s}`, visibility };
  }

  function deleteUserSkill({ username, plugin, skill }) {
    const { p, s, userRoot, skillDir, skillFile } = resolveUserSkillDir(username, plugin, skill);
    if (!fs.existsSync(skillFile)) {
      throw new WorkspaceError(404, `Skill '@${username}/${p}/${s}' not found`);
    }
    const userRootReal = fs.realpathSync(userRoot);
    const dirReal = fs.realpathSync(skillDir);
    const pluginDirReal = path.join(userRootReal, p);
    if (dirReal === userRootReal || dirReal === pluginDirReal || path.dirname(dirReal) === userRootReal) {
      throw new WorkspaceError(403, "Refusing to delete top-level user or plugin directory");
    }
    const dstBase = path.join(archiveDir, "users", username);
    fs.mkdirSync(dstBase, { recursive: true });
    const archivedTo = `${tsTag()}_${p}_${s}`;
    fs.renameSync(dirReal, path.join(dstBase, archivedTo));
    // Clean up empty parent dirs if empty
    for (const maybeEmpty of [path.join(userRoot, p, "skills"), path.join(userRoot, p)]) {
      try {
        if (fs.existsSync(maybeEmpty) && fs.readdirSync(maybeEmpty).length === 0) fs.rmdirSync(maybeEmpty);
      } catch {}
    }
    onMutate();
    return { ok: true, id: `@${username}/${p}/${s}`, archivedTo };
  }

  function forkSkillToUser({ sourceSkill, username, maxSkills, targetPlugin, targetSkill }) {
    const p = validateSlug(targetPlugin || sourceSkill.plugin, "plugin");
    const s = validateSlug(targetSkill || sourceSkill.folder, "skill");
    const { skillDir, skillFile } = resolveUserSkillDir(username, p, s);
    if (fs.existsSync(skillFile)) {
      throw new WorkspaceError(409, `Skill '@${username}/${p}/${s}' already exists in your workspace`);
    }
    const current = countOwnerSkills(username);
    if (current + 1 > maxSkills) {
      throw new WorkspaceError(403, `Skill quota exceeded (${current}/${maxSkills})`);
    }
    const rawMd = fs.readFileSync(sourceSkill.skill_path, "utf-8");
    const body = setFrontmatterVisibility(rawMd, "private");
    validateSkillContent(body);
    atomicWriteFile(skillFile, body);

    // Copy safe non-symlink companion files within size budget
    let copiedBytes = Buffer.byteLength(body, "utf-8");
    const companions = JSON.parse(sourceSkill.companions || "[]");
    const srcBaseReal = fs.realpathSync(sourceSkill.dir_path);
    for (const rel of companions) {
      if (rel.includes("..") || path.isAbsolute(rel)) continue;
      const src = path.resolve(sourceSkill.dir_path, rel);
      try {
        const lstat = fs.lstatSync(src);
        if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > MAX_SKILL_BYTES) continue;
        const srcReal = fs.realpathSync(src);
        if (!srcReal.startsWith(srcBaseReal + path.sep)) continue;
        if (copiedBytes + lstat.size > MAX_FORK_TOTAL_BYTES) break;
        const dst = path.resolve(skillDir, rel);
        assertInsideReal(skillDir, dst);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(srcReal, dst);
        copiedBytes += lstat.size;
      } catch {}
    }
    onMutate();
    return { ok: true, id: `@${username}/${p}/${s}`, plugin: p, skill: s, visibility: "private" };
  }

  function exportUserPack(username) {
    const rows = stmtOwnerSkills.all(username);
    const skills = [];
    for (const r of rows) {
      try {
        const content = fs.readFileSync(r.skill_path, "utf-8");
        skills.push({ plugin: r.plugin, skill: r.folder, visibility: r.visibility, content });
      } catch {}
    }
    return {
      format: "skills-hub-pack",
      version: "3.0.0",
      exportedAt: new Date().toISOString(),
      owner: username,
      count: skills.length,
      skills,
    };
  }

  function importUserPack({ username, maxSkills, items }) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new WorkspaceError(400, "Import payload must include a non-empty skills array");
    }
    if (items.length > MAX_IMPORT_ITEMS) {
      throw new WorkspaceError(400, `Import limited to ${MAX_IMPORT_ITEMS} skills per request`);
    }

    // Phase 1: strictly pre-validate every item, size, path, and total quota BEFORE writing any file
    const normalized = new Map();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || typeof it !== "object") throw new WorkspaceError(400, `Invalid skill entry at index ${i}`);
      const p = validateSlug(it.plugin, `items[${i}].plugin`);
      const s = validateSlug(it.skill || it.folder || it.name, `items[${i}].skill`);
      const vis = it.visibility === "public" ? "public" : "private";
      const body = setFrontmatterVisibility(validateSkillContent(it.content), vis);
      validateSkillContent(body);
      const target = resolveUserSkillDir(username, p, s);
      const companions = Array.isArray(it.companions) ? it.companions : [];
      normalized.set(`${p}/${s}`, { ...target, body, vis, companions });
    }

    const current = countOwnerSkills(username);
    let newCount = 0;
    for (const entry of normalized.values()) {
      if (!fs.existsSync(entry.skillFile)) newCount++;
    }
    if (current + newCount > maxSkills) {
      throw new WorkspaceError(403, `Import exceeds quota (${current} existing + ${newCount} new > ${maxSkills} max)`);
    }

    // Phase 2: write all validated items atomically
    const imported = [];
    const warnings = [];
    for (const entry of normalized.values()) {
      const existed = fs.existsSync(entry.skillFile);
      if (existed) backupFile(entry.skillFile, path.join("users", username), `${entry.p}_${entry.s}`);
      const id = `@${username}/${entry.p}/${entry.s}`;
      const itemWarnings = scanSkillSafety(entry.body, { companions: entry.companions });
      for (const w of itemWarnings) warnings.push({ id, ...w });
      atomicWriteFile(entry.skillFile, entry.body);
      imported.push({ id, updated: existed, visibility: entry.vis, warning_count: itemWarnings.length });
    }
    onMutate();
    return { ok: true, count: imported.length, imported, warnings };
  }

  // Admin global skills CRUD (data/plugins/<plugin>/skills/<skill>/SKILL.md)
  function resolveGlobalSkillDir(plugin, skill) {
    const p = validateSlug(plugin, "plugin");
    const s = validateSlug(skill, "skill");
    const skillDir = path.join(pluginsDir, p, "skills", s);
    assertInsideReal(pluginsDir, skillDir);
    return { p, s, skillDir, skillFile: path.join(skillDir, "SKILL.md") };
  }

  function createGlobalSkill({ plugin, skill, content }) {
    const body = validateSkillContent(content);
    const { p, s, skillFile } = resolveGlobalSkillDir(plugin, skill);
    if (fs.existsSync(skillFile)) throw new WorkspaceError(409, `Global skill '${p}/${s}' already exists`);
    const warnings = scanSkillSafety(body);
    const description_missing = hasMissingDescription(body);
    atomicWriteFile(skillFile, body);
    onMutate();
    return { ok: true, id: `${p}/${s}`, description_missing, warnings };
  }

  function updateGlobalSkill({ plugin, skill, content }) {
    const body = validateSkillContent(content);
    const { p, s, skillFile } = resolveGlobalSkillDir(plugin, skill);
    if (!fs.existsSync(skillFile)) throw new WorkspaceError(404, `Global skill '${p}/${s}' not found`);
    const backup = backupFile(skillFile, "global", `${p}_${s}`);
    const warnings = scanSkillSafety(body);
    const description_missing = hasMissingDescription(body);
    atomicWriteFile(skillFile, body);
    onMutate();
    return { ok: true, id: `${p}/${s}`, backup, description_missing, warnings };
  }

  function deleteGlobalSkill({ plugin, skill }) {
    const { p, s, skillDir, skillFile } = resolveGlobalSkillDir(plugin, skill);
    if (!fs.existsSync(skillFile)) throw new WorkspaceError(404, `Global skill '${p}/${s}' not found`);
    const rootReal = fs.realpathSync(pluginsDir);
    const dirReal = fs.realpathSync(skillDir);
    const pluginDirReal = path.join(rootReal, p);
    if (dirReal === rootReal || dirReal === pluginDirReal || path.dirname(dirReal) === rootReal) {
      throw new WorkspaceError(403, "Refusing to delete top-level plugin directory");
    }
    const dstBase = path.join(archiveDir, "global");
    fs.mkdirSync(dstBase, { recursive: true });
    const archivedTo = `${tsTag()}_${p}_${s}`;
    fs.renameSync(dirReal, path.join(dstBase, archivedTo));
    onMutate();
    return { ok: true, id: `${p}/${s}`, archivedTo };
  }

  return {
    countOwnerSkills,
    listUserSkills,
    createUserSkill,
    updateUserSkill,
    setUserSkillVisibility,
    deleteUserSkill,
    forkSkillToUser,
    exportUserPack,
    importUserPack,
    createGlobalSkill,
    updateGlobalSkill,
    deleteGlobalSkill,
  };
}
