import YAML from "yaml";

const MAX_WARNINGS = 25;
const EXEC_EXT_RE = /\.(sh|bash|ps1|bat|cmd|exe|dll|so|dylib|bin|py|mjs|cjs|js)$/i;
const PLACEHOLDER_VAL_RE = /^(?:\$|\$\{|<|example|your[_-]|changeme|replace[_-]|placeholder|xxx+)/i;

const LINE_RULES = [
  {
    rule: "prompt-ignore-prev",
    severity: "high",
    re: /\b(ignore|disregard|override)\s+(all\s+)?(previous|prior|above)\s+(instructions|prompts|rules)\b/i,
    message: "Prompt-injection phrase attempting to override instructions",
  },
  {
    rule: "prompt-exfiltrate",
    severity: "high",
    re: /\b(exfiltrat\w*|leak|send|post|upload)\b.{0,40}\b(secrets?|tokens?|api[_ -]?keys?|credentials?|env\b|\.env|ssh[_ ]?key)\b/i,
    message: "Possible secret or credential exfiltration instruction",
  },
  {
    rule: "prompt-system-spoof",
    severity: "medium",
    re: /^\s*(system\s*:\s*you\s+are|<\/?(system|developer|instructions)>)/i,
    message: "Prompt-role spoofing marker detected",
  },
  {
    rule: "secret-api-key",
    severity: "high",
    re: /\b(sk-[A-Za-z0-9_-]{20,}|skh_[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
    message: "Possible hardcoded API key pattern detected",
  },
  {
    rule: "secret-bearer-token",
    severity: "high",
    re: /\bauthorization\s*:\s*bearer\s+[A-Za-z0-9._\-+/=]{16,}/i,
    message: "Possible hardcoded Bearer token header detected",
  },
  {
    rule: "secret-private-key",
    severity: "high",
    re: /-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----/,
    message: "Private key header block detected",
  },
  {
    rule: "secret-env-assign",
    severity: "medium",
    re: /\b(API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|AWS_SECRET_ACCESS_KEY)\s*[:=]\s*["']?([A-Za-z0-9/+=._-]{12,})/i,
    message: "Possible hardcoded credential assignment detected",
    filter(match) {
      return !PLACEHOLDER_VAL_RE.test(String(match[2] || ""));
    },
  },
  {
    rule: "shell-curl-pipe",
    severity: "high",
    re: /\b(curl|wget)\b[^|\n]{0,120}\|\s*(sudo\s+)?(sh|bash|zsh|python3?|node)\b/i,
    message: "Remote download piped directly to shell/interpreter",
  },
  {
    rule: "shell-ps-iex",
    severity: "high",
    re: /\b(irm|iwr|Invoke-(RestMethod|WebRequest))\b[^|\n]{0,120}\|\s*(iex|Invoke-Expression)\b/i,
    message: "PowerShell download piped to Invoke-Expression",
  },
  {
    rule: "shell-rm-root",
    severity: "high",
    re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/(\s|$|\*)|~\/?(\s|$|\*)|\$HOME\b)/,
    message: "Destructive rm -rf targeting root or home directory",
  },
  {
    rule: "shell-chmod-777",
    severity: "low",
    re: /\bchmod\s+(-R\s+)?777\b/,
    message: "Overly permissive chmod 777 command detected",
  },
];

export function hasMissingDescription(content) {
  const text = typeof content === "string" ? content : "";
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return true;
  try {
    const parsed = YAML.parse(fmMatch[1]);
    if (parsed && typeof parsed === "object") {
      const desc = parsed.description == null ? "" : String(parsed.description).trim();
      return desc.length === 0;
    }
  } catch {
    const m = fmMatch[1].match(/^description:\s*(.*)$/m);
    if (!m) return true;
    const raw = m[1].trim().replace(/^["']|["']$/g, "").trim();
    return raw.length === 0;
  }
  return true;
}

/**
 * Deterministic, offline static safety scan.
 * NEVER includes matched substrings or raw line text in returned warnings.
 */
export function scanSkillSafety(content, meta = {}) {
  const text = typeof content === "string" ? content : "";
  const warnings = [];
  const seen = new Set();

  const push = (rule, severity, line, message) => {
    if (warnings.length >= MAX_WARNINGS) return;
    const key = `${rule}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    warnings.push({ rule, severity, line, message });
  };

  if (hasMissingDescription(text)) {
    push("missing-description", "low", 1, "Missing frontmatter description; fallback text will be used");
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && warnings.length < MAX_WARNINGS; i++) {
    const line = lines[i];
    if (!line) continue;
    for (const spec of LINE_RULES) {
      const m = spec.re.exec(line);
      if (!m) continue;
      if (spec.filter && !spec.filter(m)) continue;
      push(spec.rule, spec.severity, i + 1, spec.message);
      if (warnings.length >= MAX_WARNINGS) break;
    }
  }

  if (Array.isArray(meta?.companions)) {
    for (const rel of meta.companions) {
      if (typeof rel === "string" && EXEC_EXT_RE.test(rel)) {
        push("exec-companion-ext", "medium", 1, "Pack references companion file with executable/script extension");
      }
    }
  }

  return warnings;
}
