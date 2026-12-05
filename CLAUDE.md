# CLAUDE.md

@AGENTS.md

## Claude Code notes

- The `/querycoder` skill (`.claude/skills/querycoder/SKILL.md`) runs the config-generation workflow above end to end.
- Start the UI server with `run_in_background`, because it doesn't exit. Report the URL it prints.
- If a database MCP server is connected, prefer it for introspection over shelling out to a CLI client, and keep to read-only metadata queries.
