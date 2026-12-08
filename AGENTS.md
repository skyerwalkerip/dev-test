<!-- Written by MCP Connector from agent-context.yaml. Edit only under "## Project rules"; the rest is rewritten. -->
# Dev test

This folder is a project. Any agent working here reads this file first.

## Where things are
- `TODO.md`: the shared task list. Keep it current.
- `MEMORY/MEMORY.md`: one line per fact kept across sessions. Each fact is its own file in `MEMORY/`.
- `SKILLS/<name>/SKILL.md`: procedures that are on for the project (Agent Skills format).
- `LOGS/LOGS.md`: one line per past session. `LOGS/<session>.md` is that session's handover.
- Everything else is the work (`assets/`, `plugins/<id>/`, …).

## Rules
1. Before you start, read `MEMORY/MEMORY.md`, `TODO.md` and `LOGS/LOGS.md`. Open a fact or a past session only when it is relevant.
2. Save to memory only facts the user stated or confirmed: one fact per file, with why and how to apply it, and absolute dates (YYYY-MM-DD). Use the memory tools when you have them; otherwise write `MEMORY/<name>.md` with name, description and type (user, feedback, project or reference) frontmatter. `MEMORY.md` is rebuilt from the files.
3. Follow a skill that fits the task. Never edit `SKILLS/` directly: propose a new or changed skill with `skills_propose`, or write it to `SKILLS/_proposals/<name>/SKILL.md`. The user approves it.
4. Keep `TODO.md` current as you work.
5. When you finish, write a handover: where you got to and what is left (`log_handover`, or `LOGS/<session>.md`).

## Project rules

Write this project's own rules here. MCP Connector keeps everything from this heading down.
