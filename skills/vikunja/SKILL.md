---

name: vikunja
description: Work with Vikunja tasks, projects, labels, assignees, comments, and user search through the built-in Vikunja 2.7.0+ MCP server configured by omp-vikunja-mcp.
---

# Vikunja (Built-In MCP via `omp-vikunja-mcp`)

Oh My Pi connects directly to Vikunja's built-in Streamable HTTP endpoint (`<base>/api/v2/mcp`) through the MCP server configured by `omp-vikunja-mcp`. The plugin registers no tools of its own and starts no server; omp hosts the MCP connection and resolves the bearer header from omp's credential store or an environment variable.

Call the MCP tools mounted for the configured server name (`vikunja` by default, or the custom `--name` value when multiple instances are configured). Inspect the tools present in the current session before assuming which capabilities are available.

## Permission Presets

Every token requires the `MCP → Access` permission plus permission for each action, and all access is bounded by the user's own project permissions:

- **Read only:** Read data without modifying it.
- **Typed tools read + write (default):** Read and modify tasks, projects, labels, assignees, comments, and user search.
- **Full access:** Every operation available through MCP within the user's project permissions.

Typical tools cover projects (list/read/create/update/delete), tasks (list/read/create/update/delete, assignees, comments), labels (list/read/create/update/delete), user search, filter syntax help, and action discovery. Exact tool names depend on the configured server name and token permissions. Use filter syntax help for anything beyond a simple filter, and action discovery for operations not exposed directly. If a write tool is absent or a call is denied, do not retry blindly—check the token preset and project permissions.

## Multiple Instances

- Check `.omp/mcp.json` (project config) and the active agent directory's `mcp.json` (user config) for configured server names and endpoints.
- Project config (`.omp/mcp.json`) overrides the user config when both define the same server name.
- When multiple instances exist and the target is ambiguous, ask which instance to use before reading or editing; keep IDs scoped to the chosen instance.
- When inspecting config, never print or echo `Authorization` header values: legacy inline tokens may still be present.

## Working Rules

1. **Discover before mutating.** Inspect projects, labels, users, and matching tasks first so you reuse existing IDs and avoid duplicates. Scope task queries to the intended project where possible.
2. **Ask before destructive or broad actions.** Confirm before deleting items, applying bulk edits, moving tasks across projects, or marking tasks done/closed. Also confirm changes to assignees, priority, labels, or other state on tasks the user did not explicitly name. Proceed with ordinary single-item changes only when requested.
3. **Use MCP, not side channels.** Use the mounted MCP tools rather than calling the Vikunja API/database directly or bypassing project permissions.
4. **Report changes precisely.** For created or changed items, include title, ID, project, labels, assignees, and any comment added. Mention skipped or failed items instead of implying success.

## Connection and Token Recovery

`/vikunja`, `/mcp`, and slash-command output are user-run surfaces; `/vikunja` output is excluded from model context. Ask the user to run these commands and relay a non-secret summary. Never ask the user to paste a Vikunja token into chat—Vikunja shows each token only once under **Settings → MCP**.

- **Check config, token source, and handshake:** ask the user to run `/vikunja status [--name NAME]`.
- **Connect, repair, or migrate a legacy plaintext token:** ask the user to run `/vikunja setup [url] [--user|--project] [--omp|--env[=VAR]] [--name NAME]`.
  - OMP's credential store (`--omp`) is the default; `mcp.json` stores a command that runs `omp token`, not a plaintext token. Re-running setup migrates legacy plaintext entries.
  - Setup activates the server in the live session immediately on v0.2.0+.
- **Tools still missing:** ask the user to run `/mcp reload`. If tools remain absent, ask them to restart omp and confirm the plugin is v0.2.0 or newer (extension code loads at session startup).
- **Disconnect an entry:** ask the user to run `/vikunja remove [--user|--project] [--name NAME]`. This also deletes the stored OMP credential when no other config scope references it, but does not revoke the token in Vikunja: remind them to delete the token under **Settings → MCP**.
- **Auth failures:** HTTP 401 means the token is invalid, expired, or deleted. HTTP 403 means `MCP → Access` or the action permission is missing, or the user lacks project access. Missing permissions require creating a new token with the needed preset and deleting the old one in **Settings → MCP**.
