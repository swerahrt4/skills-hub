#!/usr/bin/env node
let raw = "";
for await (const chunk of process.stdin) raw += chunk;

let payload;
try {
  payload = JSON.parse(raw || "{}");
} catch {
  process.exit(0);
}

const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
if (prompt.length < 8 || prompt.startsWith("/")) process.exit(0);

const baseUrl = (process.env.SKILLS_HUB_URL || "http://127.0.0.1:3210").replace(/\/+$/, "");

try {
  const res = await fetch(`${baseUrl}/api/match`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task: prompt, session_id: payload.session_id, limit: 3 }),
    signal: AbortSignal.timeout(300),
  });
  if (!res.ok) process.exit(0);
  const data = await res.json();
  if (Array.isArray(data.results) && data.results.length > 0) {
    const list = data.results.slice(0, 2).map((r) => {
      const s = r.summary.length > 55 ? r.summary.slice(0, 52) + "..." : r.summary;
      return `${r.id} (${s})`;
    }).join(", ");
    process.stdout.write(`Relevant skills: ${list} — load_skill.\n`);
  }
} catch {}
