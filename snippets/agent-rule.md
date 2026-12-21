## Skills Hub (http://localhost:3210)
- Non-trivial task: call `match_skills(task, files)` once first; skip if a hook already listed skills.
- Load via `load_skill(id, outline_only=true)`, then only the needed `start_line`/`end_line`.
- Empty result = no relevant skill; continue without loading anything.
