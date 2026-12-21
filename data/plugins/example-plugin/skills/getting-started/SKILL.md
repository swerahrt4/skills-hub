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
