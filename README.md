# Skills Hub (v3.0)

Standalone, self-hostable, multi-user **Agent Skills Hub & MCP Router** built on Node.js 22+ and `node:sqlite` (zero native addons).

Skills Hub indexes reusable Markdown skill packs with **SQLite FTS5 + trigram** full-text search (English and Thai), alias expansion, and hybrid **Model Context Protocol (MCP)** endpoints so AI agents discover and progressively load only the exact instructions they need.

## Key Features

- **Bilingual FTS5 + Trigram Search**: Indexes skill names, descriptions, triggers, and Markdown bodies via `node:sqlite` FTS5 + trigram tokenizers, with configurable English/Thai alias expansion (`config/aliases.yaml`) and scoring weights (`config/router.json`).
- **Hybrid MCP Transport**: Serves both **Streamable HTTP** (`POST /mcp`, stateless JSON-RPC) and legacy **SSE** (`GET /sse` + `POST /message`), supporting MCP protocol versions `2025-06-18`, `2025-03-26`, and `2024-11-05`.
- **Three Focused MCP Tools**:
  - `match_skills(task, files?, limit?)` — Route a task and optional file paths to relevant skills.
  - `load_skill(skill_id, file?, outline_only?, start_line?, end_line?, max_chars?)` — Load full Markdown, H1–H3 heading outlines, line ranges, or safe companion files.
  - `list_domains()` — List available plugins and domains with skill counts.
- **Multi-User Workspaces & Live Indexing**: Isolated `@user/plugin/skill` namespaces alongside shared/global `plugin/skill` packs, per-skill `public`/`private` visibility, fork/export/import workflows, and a filesystem watcher that auto-reindexes on changes.
- **Authentication & Access Control**: First-Run Admin Setup Wizard in the web UI (or CLI via `npm run create-admin`), invite-code registration (`ALLOW_REGISTRATION=invite|closed`), session auth with CSRF protection, and user-scoped `skh_...` API keys (`Authorization: Bearer skh_...` or `?key=skh_...`).
- **Built-in Offline Safety Scanner**: Deterministically scans skill content (`src/safety.js`) for prompt-injection phrases, hardcoded secrets/keys, risky shell pipes and destructive commands, executable companion file extensions, and missing frontmatter descriptions—reporting findings without echoing matched raw secret values.

## Quick Start

Default URL: `http://localhost:3210/`

### Node.js 22+

```bash
npm ci
cp .env.example .env
npm start
```

Open `http://localhost:3210/` and complete the First-Run Admin Setup Wizard. Alternatively, create or reset an admin account from the CLI:

```bash
npm run create-admin
# or specify credentials:
node scripts/create-admin.mjs --username admin --password "ChangeMeStrongPassword!"
```

### Docker

```bash
docker compose up -d --build
```

Docker Compose exposes `http://localhost:3210/` (override via `PORT`) and persists `./data`, `./var`, `./archive`, and `./config` (read-only).

## Connecting MCP Clients

Point your MCP client at the Streamable HTTP endpoint (`POST /mcp`):

```json
{
  "mcpServers": {
    "skills-hub": {
      "url": "http://localhost:3210/mcp",
      "headers": {
        "Authorization": "Bearer skh_your_api_key_here"
      }
    }
  }
}
```

- For public-only skill discovery, the `Authorization` header can be omitted.
- For legacy SSE clients, use `http://localhost:3210/sse` (with the same `Authorization` header or `?key=skh_your_api_key_here`).
- See [`snippets/agent-rule.md`](./snippets/agent-rule.md) for a concise agent instruction snippet and [`hooks/prompt-match-hook.mjs`](./hooks/prompt-match-hook.mjs) for an optional stdin/stdout prompt-matching hook.

## Authoring a Skill

Place global/public skills under `data/plugins/<plugin-name>/skills/<skill-name>/SKILL.md` (or create user-scoped skills via the web UI under `@user/<plugin>/<skill>`).

Example (adapted from [`data/plugins/example-plugin/skills/getting-started/SKILL.md`](./data/plugins/example-plugin/skills/getting-started/SKILL.md)):

```markdown
---
name: getting-started
description: Sample skill demonstrating how to structure reusable Agent Skills in Skills Hub for MCP discovery and progressive loading.
triggers:
  - getting started
  - sample skill
  - create skill
---
# Getting Started with Skills Hub

Place reusable Markdown skills under `data/plugins/<plugin-name>/skills/<skill-name>/SKILL.md`.

## Recommended Structure
1. Include YAML frontmatter with `name`, `description`, and optional `triggers`.
2. Organize instructions under concise Markdown headings so agents can call `load_skill` with `outline_only=true` first and fetch only needed line ranges.
3. Keep secrets, tokens, and environment-specific credentials out of skill files — the built-in safety scanner checks saved content automatically.
```

## Configuration

Copy [`.env.example`](./.env.example) to `.env` and adjust as needed:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3210` | HTTP server port. |
| `HOST` | `0.0.0.0` | Network interface bind address. |
| `DATA_DIR` | `./data` | Root directory for global `plugins/` and per-user `users/` skill trees. |
| `VAR_DIR` | `./var` | Runtime directory for SQLite index and auth databases. |
| `ARCHIVE_DIR` | `./archive` | Backup/archive directory for deleted or replaced skill files. |
| `CONFIG_DIR` | `./config` | Directory containing `router.json` and `aliases.yaml`. |
| `PUBLIC_BASE_URL` | *(empty)* | Optional public URL for docs/tooling (UI auto-detects origin and base path). |
| `ALLOW_REGISTRATION` | `invite` | Registration mode: `invite` (invite code required) or `closed`. |
| `SKILLS_HUB_ADMIN_TOKEN` | *(empty)* | Optional legacy Bearer token for automated admin API calls (`/api/reindex`, `/api/logs`). Leave empty to use the First-Run Admin Setup Wizard. |

## Testing

Run the multi-user integration test suite (requires Node.js 22+):

```bash
npm test
```

This runs `node --test test/v3-multiuser.test.mjs`, covering setup, invite registration, workspace isolation, visibility controls, scoped `skh_...` API keys, MCP endpoints, and safety scanning.

## License

[MIT](./LICENSE)
