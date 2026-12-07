# Changelog

## 0.1.0 - 2026-12-07

- `/vikunja setup` connects a Vikunja (2.7.0 or newer) MCP server to omp: checks the instance version, verifies the token against the MCP endpoint, and writes the server to the user or project `mcp.json`, with the token stored in the file or read from an environment variable.
- `/vikunja status` shows the configured Vikunja servers and tests their connection.
- `/vikunja remove` removes the server from omp's MCP config.
