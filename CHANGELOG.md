# Changelog

## 0.2.1 - 2026-12-27

- Ship a `vikunja` agent skill covering permission presets, multiple instances, safe task edits, and OMP credential recovery.

## 0.2.0 - 2026-12-27

- `/vikunja setup` stores tokens in omp's credential store by default (`--omp`) and keeps plaintext tokens out of `mcp.json`; `--env[=VAR]` remains supported, and legacy inline entries are still recognized.
- Setup loads the server into the current omp session immediately, mounting new servers or refreshing existing ones without `/mcp reload`.
- `/vikunja status` resolves OMP credentials, and `/vikunja remove` deletes the corresponding credential when no other config scope references it.

## 0.1.0 - 2026-12-07

- `/vikunja setup` connects a Vikunja (2.7.0 or newer) MCP server to omp: checks the instance version, verifies the token against the MCP endpoint, and writes the server to the user or project `mcp.json`, with the token stored in the file or read from an environment variable.
- `/vikunja status` shows the configured Vikunja servers and tests their connection.
- `/vikunja remove` removes the server from omp's MCP config.
