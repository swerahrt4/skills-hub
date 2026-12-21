import path from "node:path";
import { loadRouterConfig } from "./indexer.js";

const SESSION_TTL_MS = 30 * 60 * 1000;
const SESSION_MAX = 1000;

function compileAliasRules(rawAliases) {
  return (rawAliases || []).map((rule) => {
    const matchers = (rule.match || []).map((m) => {
      const s = String(m);
      const rx = s.match(/^\/(.+)\/([a-z]*)$/i);
      if (rx) {
        const flags = rx[2].includes("u") ? rx[2] : rx[2] + "u";
        return { type: "regex", re: new RegExp(rx[1], flags) };
      }
      return { type: "sub", needle: s.toLowerCase() };
    });
    return {
      matchers,
      expand: (rule.expand || []).map((x) => String(x).toLowerCase()),
      skills: new Set((rule.skills || []).map(String)),
    };
  });
}

function quoteFtsTokens(tokens) {
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

export function createRouter({ db, configDir }) {
  let config = loadRouterConfig(configDir);
  let compiledAliases = compileAliasRules(config.aliases);
  let stopwords = new Set((config.router.stopwords || []).map((s) => s.toLowerCase()));
  const sessionCache = new Map();

  function reloadConfig() {
    config = loadRouterConfig(configDir);
    compiledAliases = compileAliasRules(config.aliases);
    stopwords = new Set((config.router.stopwords || []).map((s) => s.toLowerCase()));
  }

  const stmtFts = db.prepare(`
    SELECT rowid, -bm25(skills_fts, 20, 6, 3, 12, 8, 5, 0.4) AS r
    FROM skills_fts
    WHERE skills_fts MATCH ?
    ORDER BY r DESC
    LIMIT 40
  `);
  const stmtTri = db.prepare(`
    SELECT rowid, -bm25(skills_tri, 8, 4, 3, 1) AS r
    FROM skills_tri
    WHERE skills_tri MATCH ?
    ORDER BY r DESC
    LIMIT 40
  `);
  const stmtActiveAll = db.prepare(`
    SELECT rowid, id, plugin, folder, name, summary, domains, triggers, file_globs, priority, owner, visibility
    FROM skills
    WHERE active = 1 AND canonical_id = id AND auto_match = 1
  `);
  const stmtLog = db.prepare(`
    INSERT INTO match_logs (ts, kind, session_id, query, files, results, top_score, latency_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  function getSessionMap(sessionId) {
    const now = Date.now();
    let entry = sessionCache.get(sessionId);
    if (entry) {
      sessionCache.delete(sessionId);
      sessionCache.set(sessionId, entry);
      for (const [sid, ts] of entry.shown) {
        if (now - ts > SESSION_TTL_MS) entry.shown.delete(sid);
      }
      return entry.shown;
    }
    if (sessionCache.size >= SESSION_MAX) {
      const oldestKey = sessionCache.keys().next().value;
      sessionCache.delete(oldestKey);
    }
    entry = { shown: new Map() };
    sessionCache.set(sessionId, entry);
    return entry.shown;
  }

  function logEvent({ kind, sessionId = null, query = "", files = [], results = [], topScore = 0, latencyMs = 0 }) {
    try {
      const safeFiles = JSON.stringify(files.map((f) => path.basename(String(f))));
      const safeResults = JSON.stringify(results.map((r) => ({ id: r.id, score: +r.score.toFixed(2) })));
      stmtLog.run(
        Date.now(),
        kind,
        sessionId ? String(sessionId).slice(0, 128) : null,
        String(query).slice(0, 200),
        safeFiles,
        safeResults,
        topScore,
        +latencyMs.toFixed(3)
      );
    } catch {}
  }

  function match({ task, files = [], limit = 5, minScore, sessionId, debug = false, log = true, owner = null }) {
    const t0 = performance.now();
    const rc = config.router;
    const lim = Math.max(1, Math.min(10, Number(limit) || 5));
    const threshold = minScore !== undefined && minScore !== null ? Number(minScore) : rc.min_score;
    const fileList = Array.isArray(files) ? files.map(String).filter(Boolean) : [];

    const q = String(task || "").normalize("NFKC").toLowerCase().slice(0, 2000);

    // 1. Alias expansion
    const expandedTokens = [];
    const aliasTargetIds = new Set();
    const matchedAliasTerms = [];
    for (const rule of compiledAliases) {
      let hit = false;
      for (const m of rule.matchers) {
        if (m.type === "regex" ? m.re.test(q) : q.includes(m.needle)) {
          hit = true;
          break;
        }
      }
      if (hit) {
        expandedTokens.push(...rule.expand);
        for (const id of rule.skills) aliasTargetIds.add(id);
        if (rule.expand.length) matchedAliasTerms.push(rule.expand[0]);
      }
    }

    // 2. Symbol-safe tokenization
    const combined = `${q} ${expandedTokens.join(" ")}`;
    const rawTokens = combined.match(/[\p{L}\p{M}\p{N}#+]+/gu) || [];
    const seenTok = new Set();
    const tokens = [];
    for (const tok of rawTokens) {
      if (stopwords.has(tok)) continue;
      if (tok.length < 2 && tok !== "c" && tok !== "r") continue;
      if (!seenTok.has(tok)) {
        seenTok.add(tok);
        tokens.push(tok);
        if (tokens.length >= 24) break;
      }
    }
    const ftsQuery = tokens.length ? quoteFtsTokens(tokens) : "";

    // 3. Trigram query (non-ASCII runs >= 3 chars, with sliding 5-char shingles for long unspaced runs)
    const rawRuns = q.match(/[^\x00-\x7F]{3,}/g) || [];
    const triChunks = [];
    const seenTri = new Set();
    const addTri = (c) => {
      if (c.length >= 3 && !stopwords.has(c) && !seenTri.has(c) && triChunks.length < 16) {
        seenTri.add(c);
        triChunks.push(c);
      }
    };
    for (const run of rawRuns) {
      const parts = run.replace(/(ช่วย|หน่อย|ครับ|ค่ะ|คะ|มั้ย|ไหม|และ|หรือ|ให้|การ|ทำ|ความ)/g, " ").trim().split(/\s+/);
      for (const p of parts) {
        if (p.length < 3) continue;
        if (p.length <= 7) {
          addTri(p);
        } else {
          for (let i = 0; i <= p.length - 5; i += 2) addTri(p.slice(i, i + 5));
          addTri(p.slice(-5));
        }
      }
    }
    const triQuery = triChunks.length ? quoteFtsTokens(triChunks) : "";

    // 4. Query FTS5 & Trigram
    const ftsScores = new Map();
    const triScores = new Map();
    if (ftsQuery) {
      try {
        for (const row of stmtFts.all(ftsQuery)) {
          if (row.r > 0) ftsScores.set(row.rowid, row.r);
        }
      } catch {}
    }
    if (triQuery) {
      try {
        for (const row of stmtTri.all(triQuery)) {
          if (row.r > 0) triScores.set(row.rowid, row.r);
        }
      } catch {}
    }

    // 5. Evaluate candidates
    const k = rc.k || 10;
    const kTri = rc.k_tri || 10;
    const wF = rc.weights?.fts ?? 0.45;
    const wM = rc.weights?.meta ?? 0.30;
    const wG = rc.weights?.glob ?? 0.25;
    const expandedSet = new Set(tokens);

    const allSkills = stmtActiveAll.all().filter(
      (s) => s.visibility === "public" || (owner && s.owner === owner)
    );
    const byRowid = new Map();
    for (const s of allSkills) byRowid.set(s.rowid, s);

    const candidateRowids = new Set([...ftsScores.keys(), ...triScores.keys()]);
    if (aliasTargetIds.size > 0 || fileList.length > 0) {
      for (const s of allSkills) {
        if (aliasTargetIds.has(s.id) || (fileList.length > 0 && s.file_globs !== "[]")) {
          candidateRowids.add(s.rowid);
        }
      }
    }

    const scored = [];
    for (const rowid of candidateRowids) {
      const s = byRowid.get(rowid);
      if (!s) continue;

      const rU = ftsScores.get(rowid) || 0;
      const rT = triScores.get(rowid) || 0;
      const Fu = rU > 0 ? rU / (rU + k) : 0;
      const Ft = rT > 0 ? rT / (rT + kTri) : 0;
      const F = Math.max(Fu, 0.85 * Ft);

      const domains = JSON.parse(s.domains);
      const triggers = JSON.parse(s.triggers);
      const fileGlobs = JSON.parse(s.file_globs);

      let M = 0;
      const aliasTargeted = aliasTargetIds.has(s.id);
      if (aliasTargeted || triggers.some((t) => q.includes(t.toLowerCase()))) {
        M = 1.0;
      } else if (domains.length || triggers.length) {
        const metaWords = [...domains, ...triggers]
          .join(" ")
          .toLowerCase()
          .match(/[\p{L}\p{M}\p{N}#+]+/gu) || [];
        if (metaWords.some((w) => expandedSet.has(w))) M = 0.7;
      }

      let G = 0;
      if (fileList.length > 0 && fileGlobs.length > 0) {
        let hits = 0;
        for (const f of fileList) {
          if (fileGlobs.some((g) => path.matchesGlob(f, g))) hits++;
        }
        G = hits / fileList.length;
      }

      let wSum = wF;
      let wsSum = wF * F;
      const hasMetaScope = triggers.length > 0 || domains.length > 0 || aliasTargeted;
      if (hasMetaScope) {
        wSum += wM;
        wsSum += wM * M;
      }
      const hasGlobScope = fileList.length > 0 && fileGlobs.length > 0;
      if (hasGlobScope) {
        wSum += wG;
        wsSum += wG * G;
      }

      const weightedSum = wsSum / wSum;
      const base = Math.max(F, weightedSum);
      const score = Math.min(1, base * (1 + 0.1 * s.priority));

      if (score < threshold) continue;

      const matchedBy = [];
      if (Fu > 0) matchedBy.push("fts");
      if (Ft > 0) matchedBy.push("trigram");
      if (M > 0) matchedBy.push("meta");
      if (G > 0) matchedBy.push("glob");

      scored.push({
        id: s.id,
        score: +score.toFixed(4),
        summary: s.summary,
        matched_by: matchedBy,
        _raw: { rU: +rU.toFixed(4), rT: +rT.toFixed(4), Fu: +Fu.toFixed(4), Ft: +Ft.toFixed(4), F: +F.toFixed(4), M, G: +G.toFixed(4), weightedSum: +weightedSum.toFixed(4) },
      });
    }

    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

    // 6. Session suppression (REST, scoped per owner)
    const suppressed = [];
    let filtered = scored;
    if (sessionId) {
      const shown = getSessionMap(`${owner || "public"}:${sessionId}`);
      const now = Date.now();
      filtered = [];
      for (const item of scored) {
        if (shown.has(item.id)) {
          suppressed.push(item.id);
        } else {
          filtered.push(item);
        }
      }
      const out = filtered.slice(0, lim);
      for (const item of out) shown.set(item.id, now);
      filtered = out;
    } else {
      filtered = scored.slice(0, lim);
    }

    const latencyMs = performance.now() - t0;
    const topScore = filtered.length ? filtered[0].score : 0;

    if (log) {
      logEvent({
        kind: filtered.length ? "match" : "zero",
        sessionId,
        query: task,
        files: fileList,
        results: filtered,
        topScore,
        latencyMs,
      });
    }

    const items = filtered.map(({ id, score, summary, matched_by }) => ({
      id,
      score: +score.toFixed(2),
      summary,
      matched_by,
    }));

    if (!debug) return { results: items, latencyMs };

    return {
      results: items,
      latencyMs: +latencyMs.toFixed(3),
      debug: {
        expanded: matchedAliasTerms,
        fts_query: ftsQuery,
        tri_query: triQuery,
        top_raw: scored.slice(0, 5).map((x) => ({ id: x.id, score: x.score, ...x._raw })),
        suppressed,
        latency_ms: +latencyMs.toFixed(3),
      },
    };
  }

  return { match, reloadConfig, logEvent };
}
