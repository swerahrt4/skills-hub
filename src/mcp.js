import fs from "node:fs";
import path from "node:path";

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const MCP_TOOLS = [
  {
    name: "match_skills",
    description: "Route task + optional file paths to relevant skills.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "User task or query" },
        files: { type: "array", items: { type: "string" }, description: "Relevant file paths" },
        limit: { type: "number", description: "Max skills (default 5, max 10)" },
      },
      required: ["task"],
    },
  },
  {
    name: "load_skill",
    description: "Load skill markdown, outline, line slice, or companion file.",
    inputSchema: {
      type: "object",
      properties: {
        skill_id: { type: "string", description: "Skill ID (plugin/skill or @user/plugin/skill)" },
        file: { type: "string", description: "Relative companion path or dir" },
        outline_only: { type: "boolean", description: "Return H1-H3 headings + lines" },
        start_line: { type: "number", description: "1-based start line" },
        end_line: { type: "number", description: "1-based end line" },
        max_chars: { type: "number", description: "Max chars (default 12000)" },
      },
      required: ["skill_id"],
    },
  },
  {
    name: "list_domains",
    description: "List plugins and domains with skill counts.",
    inputSchema: { type: "object", properties: {} },
  },
];

export function canAccessSkill(skill, principal) {
  if (!skill) return false;
  if (skill.visibility === "public") return true;
  if (principal && principal.username && skill.owner === principal.username) return true;
  return false;
}

export function createMcpHandler({ db, router }) {
  const stmtFindById = db.prepare("SELECT * FROM skills WHERE id = ?");
  const stmtFindByFolder = db.prepare(`
    SELECT * FROM skills WHERE folder = ?
    ORDER BY active DESC, (canonical_id = id) DESC, priority DESC, length(rel_path) ASC
  `);
  const stmtAllSkillDirs = db.prepare("SELECT dir_path FROM skills");
  const stmtPublicPluginCounts = db.prepare(`
    SELECT plugin, COUNT(*) AS cnt FROM skills
    WHERE active = 1 AND canonical_id = id AND visibility = 'public'
    GROUP BY plugin ORDER BY cnt DESC, plugin ASC
  `);
  const stmtScopedPluginCounts = db.prepare(`
    SELECT plugin, COUNT(*) AS cnt FROM skills
    WHERE active = 1 AND canonical_id = id AND (visibility = 'public' OR owner = ?)
    GROUP BY plugin ORDER BY cnt DESC, plugin ASC
  `);
  const stmtPublicDomains = db.prepare(`
    SELECT domains FROM skills WHERE active = 1 AND canonical_id = id AND visibility = 'public' AND domains != '[]'
  `);
  const stmtScopedDomains = db.prepare(`
    SELECT domains FROM skills WHERE active = 1 AND canonical_id = id AND (visibility = 'public' OR owner = ?) AND domains != '[]'
  `);
  const stmtSearchLegacy = db.prepare(`
    SELECT id, name, plugin, folder, description, owner, visibility FROM skills
    WHERE active = 1 AND canonical_id = id
  `);

  function buildInstructions() {
    const rows = stmtPublicPluginCounts.all();
    const top = rows.slice(0, 8).map((r) => `${r.plugin.replace(/-plugin$/, "")}(${r.cnt})`).join(" ");
    const rest = rows.length > 8 ? ` +${rows.length - 8} more` : "";
    return `Skill router. Workflow: match_skills(task, files?) -> load_skill(id, outline_only=true) -> load_skill(id, start_line, end_line). Empty match = no relevant skill; proceed without. Domains: ${top}${rest}`;
  }

  function resolveSafeFile(skill, relFile) {
    if (!relFile || path.isAbsolute(relFile)) return { error: "Absolute paths not allowed." };
    let baseReal;
    try {
      baseReal = fs.realpathSync(skill.dir_path);
    } catch {
      return { error: "Skill directory missing." };
    }
    const resolved = path.resolve(skill.dir_path, relFile);
    if (resolved !== skill.dir_path && !resolved.startsWith(skill.dir_path + path.sep)) {
      return { error: "Path traversal denied." };
    }
    if (!fs.existsSync(resolved)) {
      return { error: `File not found: ${relFile}` };
    }
    let realTarget;
    try {
      realTarget = fs.realpathSync(resolved);
    } catch {
      return { error: `Cannot resolve path: ${relFile}` };
    }
    if (realTarget !== baseReal && !realTarget.startsWith(baseReal + path.sep)) {
      return { error: "Symlink outside skill directory denied." };
    }
    // Reject access into nested skill directories
    const allDirs = stmtAllSkillDirs.all();
    for (const row of allDirs) {
      if (row.dir_path === skill.dir_path) continue;
      let nestedReal;
      try {
        nestedReal = fs.realpathSync(row.dir_path);
      } catch {
        continue;
      }
      if (
        nestedReal.startsWith(baseReal + path.sep) &&
        (realTarget === nestedReal || realTarget.startsWith(nestedReal + path.sep))
      ) {
        return { error: "Nested skill directory cannot be accessed as companion." };
      }
    }
    return { path: realTarget, baseReal };
  }

  function formatSlice(content, startLine, endLine, maxChars) {
    const lines = content.split(/\r?\n/);
    let out = (startLine || endLine)
      ? lines.slice(Math.max(0, (startLine || 1) - 1), endLine || lines.length).join("\n")
      : content;
    const cap = maxChars > 0 ? maxChars : 12000;
    if (out.length > cap) {
      out = `${out.slice(0, cap)}\n\n[Truncated at ${cap}/${out.length} chars. Use outline_only or start_line/end_line.]`;
    }
    return out;
  }

  function readCompanionFile(skill, relFile, { startLine, endLine, maxChars } = {}) {
    const checked = resolveSafeFile(skill, String(relFile || ""));
    if (checked.error) return { error: checked.error };
    const stat = fs.statSync(checked.path);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(checked.path, { withFileTypes: true })
        .filter((e) => !e.name.startsWith("."))
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
      return { isDir: true, size: 0, text: `Directory ${relFile}:\n${entries.join("\n") || "(empty)"}` };
    }
    if (stat.size > 1024 * 1024) {
      return { size: stat.size, text: `Oversized file (>1MB): ${relFile} (${stat.size} bytes)` };
    }
    const buf = fs.readFileSync(checked.path);
    const probe = buf.subarray(0, 8192);
    if (probe.includes(0)) {
      return { binary: true, size: stat.size, text: `Binary file: ${relFile} (${stat.size} bytes)` };
    }
    return {
      size: stat.size,
      text: formatSlice(buf.toString("utf-8"), startLine, endLine, maxChars),
    };
  }

  function findAccessibleSkill(skillId, principal) {
    const owner = principal?.username || null;
    if (owner && !skillId.startsWith("@")) {
      const owned = stmtFindById.get(`@${owner}/${skillId}`);
      if (owned && canAccessSkill(owned, principal)) return owned;
    }
    const exact = stmtFindById.get(skillId);
    if (exact) {
      return canAccessSkill(exact, principal) ? exact : null;
    }
    const byFolder = stmtFindByFolder.all(skillId).filter((s) => canAccessSkill(s, principal));
    if (!byFolder.length) return null;
    if (owner) {
      const ownMatch = byFolder.find((s) => s.owner === owner);
      if (ownMatch) return ownMatch;
    }
    return byFolder[0];
  }

  function loadSkill(args = {}, principal = null) {
    const skillId = args.skill_id;
    if (!skillId) return { text: "Error: skill_id required.", isError: true };
    const skill = findAccessibleSkill(String(skillId), principal);
    if (!skill) return { text: `Error: Skill '${skillId}' not found.`, isError: true };

    router.logEvent({ kind: "load", query: skill.id, results: [{ id: skill.id, score: 1 }] });

    if (args.file) {
      const res = readCompanionFile(skill, String(args.file), {
        startLine: args.start_line,
        endLine: args.end_line,
        maxChars: args.max_chars,
      });
      if (res.error) return { text: `Error: ${res.error}`, isError: true };
      return { text: res.text, isError: false };
    }

    const content = fs.readFileSync(skill.skill_path, "utf-8");
    const companions = JSON.parse(skill.companions || "[]");
    const compFooter = companions.length
      ? `\n\n[Companions (${companions.length}): ${companions.slice(0, 15).join(", ")}${companions.length > 15 ? `, (+${companions.length - 15} more; load_skill file="references/")` : ""}]`
      : "";

    if (args.outline_only) {
      if (skill.size_chars <= 2500) {
        return { text: `${content}${compFooter}`, isError: false };
      }
      const headings = JSON.parse(skill.headings || "[]");
      let outline = headings.length
        ? headings.map(([ln, lv, txt]) => `L${ln}: ${"#".repeat(lv)} ${txt}`).join("\n")
        : "(no headings)";
      if (outline.length > 3600) {
        const h12 = headings.filter(([, lv]) => lv <= 2);
        outline = h12.map(([ln, lv, txt]) => `L${ln}: ${"#".repeat(lv)} ${txt}`).join("\n") +
          `\n(${headings.length - h12.length} H3 headings omitted)`;
      }
      return {
        text: `# ${skill.id} (${skill.line_count} lines, ${skill.size_chars} chars)\n${outline}${compFooter}`,
        isError: false,
      };
    }

    const body = formatSlice(content, args.start_line, args.end_line, args.max_chars);
    return { text: `${body}${compFooter}`, isError: false };
  }

  function listDomains(principal = null) {
    const owner = principal?.username || null;
    const pRows = owner ? stmtScopedPluginCounts.all(owner) : stmtPublicPluginCounts.all();
    const plugins = {};
    for (const r of pRows) plugins[r.plugin] = r.cnt;
    const dRows = owner ? stmtScopedDomains.all(owner) : stmtPublicDomains.all();
    const fmDomains = {};
    for (const r of dRows) {
      for (const d of JSON.parse(r.domains)) {
        fmDomains[d] = (fmDomains[d] || 0) + 1;
      }
    }
    return Object.keys(fmDomains).length ? { plugins, domains: fmDomains } : plugins;
  }

  async function handleSingle(reqBody, principal = null) {
    if (!reqBody || typeof reqBody !== "object") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const { id, method, params } = reqBody;
    const isNotification = id === undefined || id === null;
    const owner = principal?.username || null;

    if (method === "notifications/initialized" || (isNotification && method?.startsWith("notifications/"))) {
      return null;
    }

    if (method === "initialize") {
      const reqVer = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(reqVer) ? reqVer : SUPPORTED_PROTOCOLS[0];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "remote-skills-hub", version: "3.0.0" },
          instructions: buildInstructions(),
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments || {};
      const ok = (text, isError = false) => ({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) },
      });

      if (toolName === "match_skills") {
        const { results } = router.match({
          task: args.task,
          files: args.files,
          limit: args.limit ?? 5,
          owner,
        });
        return ok(JSON.stringify(results));
      }

      if (toolName === "load_skill" || toolName === "get_remote_skill") {
        const res = loadSkill(args, principal);
        return ok(res.text, res.isError);
      }

      if (toolName === "list_domains") {
        return ok(JSON.stringify(listDomains(principal)));
      }

      // Hidden legacy aliases (v1.1 compat, strictly scoped)
      if (toolName === "search_remote_skills") {
        const q = String(args.query || "").toLowerCase();
        const cat = String(args.category || "").toLowerCase();
        const lim = args.limit || 10;
        let rows = stmtSearchLegacy.all().filter((s) => canAccessSkill(s, principal));
        if (cat) rows = rows.filter((s) => s.plugin.toLowerCase().includes(cat));
        if (q) {
          rows = rows.filter(
            (s) =>
              s.name.toLowerCase().includes(q) ||
              s.description.toLowerCase().includes(q) ||
              s.folder.toLowerCase().includes(q)
          );
        }
        return ok(
          JSON.stringify(
            rows.slice(0, lim).map((s) => ({
              id: s.id,
              name: s.name,
              plugin: s.plugin,
              description: s.description.length > 160 ? s.description.slice(0, 157) + "..." : s.description,
            }))
          )
        );
      }

      if (toolName === "list_remote_plugins") {
        const map = {};
        const pRows = owner ? stmtScopedPluginCounts.all(owner) : stmtPublicPluginCounts.all();
        for (const r of pRows) map[r.plugin] = r.cnt;
        return ok(JSON.stringify(map));
      }

      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Tool not found: ${toolName}` } };
    }

    if (isNotification) return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  async function handleRequest(body, principal = null) {
    if (Array.isArray(body)) {
      const out = [];
      for (const item of body) {
        const r = await handleSingle(item, principal);
        if (r !== null) out.push(r);
      }
      return out.length ? out : null;
    }
    return handleSingle(body, principal);
  }

  return { handleRequest, readCompanionFile, MCP_TOOLS };
}
