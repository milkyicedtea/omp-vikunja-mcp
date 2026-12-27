# omp Vikunja MCP

Connects [Oh My Pi](https://omp.sh) to the [MCP server](https://vikunja.io/help/mcp/) built into [Vikunja](https://vikunja.io) 2.7.0 and newer. The `/vikunja` command checks your instance, verifies a Vikunja MCP token, and writes the server into omp's MCP config. omp then connects to the server and makes Vikunja's tools for tasks, projects, labels, and comments available to the agent.

## Install

```sh
omp install github:milkyicedtea/omp-vikunja-mcp#v0.2.1
```

For local development:

```sh
omp plugin link /path/to/omp-vikunja-mcp
```

Start a new omp session after installation.

## Connect your Vikunja

1. In Vikunja, open Settings → MCP and create a token. The **Read only** preset only lets the assistant look things up. The default **Typed tools read + write** preset also lets it create and change tasks, projects, labels, assignees, and comments. Copy the token, because Vikunja shows it only once.
2. Run `/vikunja setup` in omp and enter your Vikunja URL. You can use the bare host (`vikunja.example`), the web app URL, an `/api/v1` URL, or the full `/api/v2/mcp` endpoint.
3. Choose where omp loads the server:
   - **User:** every project, saved in `~/.omp/agent/mcp.json` or the active profile's agent directory.
   - **Project:** this directory only, saved in `.omp/mcp.json`.
4. Choose how omp gets the token: OMP credentials (recommended) or an environment variable. Paste the token into the masked prompt if asked.
5. Setup loads the server into the current session. If it cannot, it puts `/mcp reload` in the prompt for you.

Setup checks the instance version through `/api/v1/info`, then connects to the MCP endpoint with the token and lists its tools before writing anything or saving the credential. A wrong URL, an old Vikunja, a rejected token (HTTP 401), or a token without the MCP → Access permission (HTTP 403) stops setup with a message saying so.

### Token storage

- **OMP credential store (recommended):** the token is saved in omp's credential store (`agent.db`) under `vikunja-mcp` (or `vikunja-mcp-<name>` with a custom `--name`). The config holds `Authorization: !printf 'Bearer %s' "$(omp token vikunja-mcp)"`, so no plaintext token is written to `mcp.json`. omp runs the command when it loads the server, so `omp` must be on `PATH`. Re-run `/vikunja setup` to move a legacy plaintext token out of the config.
- **Environment variable:** the config holds `Authorization: Bearer ${VIKUNJA_MCP_TOKEN}`. omp fills in the value when it loads the MCP config, so the variable must be set in the environment that starts omp. Use this when the token comes from your environment or CI.

```sh
export VIKUNJA_MCP_TOKEN='<token>'
omp
```

If the variable is already set when you run `/vikunja setup --env`, setup uses it and does not prompt for the token.

## Agent skill

The plugin ships a `vikunja` skill (`skills/vikunja/SKILL.md`) that guides omp agents through permission presets, safe task edits, multiple instances, and token recovery. Agents pick it up automatically when the plugin is installed; no extra setup is needed.

## Commands

```text
/vikunja setup [url] [--user|--project] [--omp|--env[=VAR]] [--name NAME]
/vikunja status [--name NAME]
/vikunja remove [--user|--project] [--name NAME]
```

| Option        | Meaning                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------- |
| `--user`      | Use the user MCP config (`<agentDir>/mcp.json`)                                              |
| `--project`   | Use the project MCP config (`.omp/mcp.json`)                                                 |
| `--omp`       | Store the token in omp's credential store (default choice)                                   |
| `--env[=VAR]` | Reference the token as `${VAR}`; `VAR` defaults to `VIKUNJA_MCP_TOKEN`                       |
| `--name NAME` | MCP server name, `vikunja` by default; use different names to connect more than one instance |

Options you leave out are asked for interactively.

- `status` lists the server entry in the project and user configs, shows how each gets its token (OMP credentials, environment variable, or legacy plaintext), and runs the same connection check as setup.
- `remove` deletes the entry and removes its OMP credential when no other scope still references it. It does not revoke the token in Vikunja: delete the token under Settings → MCP when you no longer need it.

## Behavior

- Writes a Streamable HTTP server entry (`type: "http"`) for `<base>/api/v2/mcp` with an `Authorization` header supplied by omp's credential store or an environment variable. omp hosts the connection itself. The plugin starts no process and adds no tools of its own.
- Setup mounts or restarts the server in the live omp MCP manager immediately, so the new tools are available without `/mcp reload`. If no live manager is available, setup falls back to putting `/mcp reload` in the prompt.
- Keeps every other server and top-level key in the config file. If the server name is in that file's `disabledServers`, setup removes it so the new server connects.
- Refuses to overwrite a config file that is not valid JSON. Asks before replacing an existing entry with the same name.
- Project config (`.omp/mcp.json`) takes precedence over the user config when both define the same server name.
- Setup and status output is shown to you but is not sent to the model.

## Development

```sh
bun install
bun run typecheck
bun test
bun run check    # biome format + lint, with fixes
```

The tests cover URL normalization, argument parsing, `mcp.json` editing, and the MCP handshake (plain JSON and streamed responses, paging, session close, 401/404 errors) against a fake Vikunja server. A live smoke test needs a Vikunja 2.7.0+ instance and an MCP token:

```sh
omp --extension .
# then: /vikunja setup https://vikunja.example --project --omp
```

## Release

Update `package.json` and the matching dated section in `CHANGELOG.md`, then push a `v<version>` tag. The release workflow checks that the tag, package version, and changelog agree, runs the typecheck, tests, and lint, and creates a GitHub Release with the changelog section as its notes.
