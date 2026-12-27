/**
 * /vikunja — connect omp to a Vikunja instance's MCP server (Vikunja >= 2.7.0).
 *
 *   /vikunja setup [url] [--user|--project] [--omp|--env[=VAR]] [--name NAME]
 *   /vikunja status [--name NAME]
 *   /vikunja remove [--user|--project] [--name NAME]
 *
 * Writes a Streamable HTTP entry with a bearer header into omp's user (`<agentDir>/mcp.json`)
 * or project (`.omp/mcp.json`) MCP config; omp itself hosts the connection.
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp";
import {
	buildServerConfig,
	type ConfiguredToken,
	credentialProvider,
	DEFAULT_SERVER_NAME,
	DEFAULT_TOKEN_ENV,
	describeToken,
	errorMessage,
	fetchInstanceInfo,
	type HttpServerConfig,
	instanceFromEndpoint,
	type McpConfigFile,
	normalizeInstance,
	probeMcp,
	readConfigFile,
	removeServer,
	resolveToken,
	type TokenSource,
	upsertServer,
} from "./vikunja";

type Scope = "user" | "project";
type TokenMode = "omp" | "env";

interface CommandArgs {
	sub: "setup" | "status" | "remove";
	url?: string;
	scope?: Scope;
	tokenMode?: TokenMode;
	envVar: string;
	name: string;
}

const SUBCOMMANDS = [
	{ value: "setup", label: "setup", description: "Connect a Vikunja instance (URL, token, scope)" },
	{ value: "status", label: "status", description: "Show configured Vikunja servers and test them" },
	{ value: "remove", label: "remove", description: "Remove the Vikunja server from omp's MCP config" },
];

const SCOPE_USER = "User: every project";
const SCOPE_PROJECT = "Project: this directory only (.omp/mcp.json)";
const TOKEN_ENV = "Environment variable";
const TOKEN_OMP = "OMP credential store";

export function parseArgs(input: string): CommandArgs {
	const words = input.trim().split(/\s+/).filter(Boolean);
	const args: CommandArgs = { sub: "setup", envVar: DEFAULT_TOKEN_ENV, name: DEFAULT_SERVER_NAME };
	const first = words[0];
	if (first === "setup" || first === "status" || first === "remove") {
		args.sub = first;
		words.shift();
	}
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		if (word === "--user") args.scope = "user";
		else if (word === "--project") args.scope = "project";
		else if (word === "--omp") args.tokenMode = "omp";
		else if (word === "--env" || word.startsWith("--env=")) {
			args.tokenMode = "env";
			const variable = word.slice("--env=".length);
			if (word.includes("=")) {
				if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable))
					throw new Error(`Invalid environment variable name: ${variable}`);
				args.envVar = variable;
			}
		} else if (word === "--name" || word.startsWith("--name=")) {
			const name = word.includes("=") ? word.slice("--name=".length) : words[++i];
			if (!name || !/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error("--name needs letters, digits, '.', '_' or '-'");
			args.name = name;
		} else if (word.startsWith("--")) throw new Error(`Unknown option ${word}`);
		else if (args.url === undefined) args.url = word;
		else throw new Error(`Unexpected argument ${word}`);
	}
	return args;
}

function configPath(scope: Scope, ctx: ExtensionCommandContext): string {
	return scope === "user" ? path.join(getAgentDir(), "mcp.json") : path.join(ctx.cwd, ".omp", "mcp.json");
}

function suggestReload(ctx: ExtensionCommandContext): void {
	if (ctx.ui.supportsEditor && !ctx.ui.getEditorText().trim()) ctx.ui.setEditorText("/mcp reload");
}

function describeTokenSource(source: ConfiguredToken | undefined, token: string | undefined): string {
	if (!source) return "(no bearer header)";
	if (source.kind === "omp") return `OMP credentials (${source.provider}${token ? "" : ", not stored"})`;
	if (source.kind === "env") return `$${source.variable}${token ? "" : " (not set)"}`;
	return "stored in config (plain text)";
}

async function credentialStillReferenced(
	name: string,
	provider: string,
	ctx: ExtensionCommandContext,
): Promise<boolean> {
	for (const scope of ["project", "user"] as const) {
		try {
			const entry = (await readConfigFile(configPath(scope, ctx))).mcpServers?.[name];
			const source = entry ? describeToken(entry) : undefined;
			if (source?.kind === "omp" && source.provider === provider) return true;
		} catch {
			return true;
		}
	}
	return false;
}

function report(pi: ExtensionAPI, lines: string[]): void {
	pi.sendMessage({
		customType: "vikunja-mcp",
		content: lines.join("\n"),
		display: true,
		// Setup output is for the operator; keep it (and anything resembling credentials) away from the model.
		excludeFromContext: true,
		attribution: "user",
	});
}

export interface ServerActivator {
	listServers(): Array<{ name: string; origin: string }>;
	mountServer(name: string, config: HttpServerConfig, options?: { replace?: boolean }): Promise<unknown>;
	restartServer(name: string): Promise<unknown>;
}

/** Mount a new server or refresh an existing one in the live omp MCP manager. */
export async function activateServer(
	manager: ServerActivator | undefined,
	name: string,
	config: HttpServerConfig,
): Promise<boolean> {
	if (!manager) return false;
	const existing = manager.listServers().find((server) => server.name === name);
	if (!existing) {
		await manager.mountServer(name, config);
		return true;
	}
	if (existing.origin === "mounted") {
		await manager.mountServer(name, config, { replace: true });
		return true;
	}
	const updater = manager as ServerActivator & {
		updateServerConfig?: (name: string, config: HttpServerConfig) => Promise<unknown> | undefined;
	};
	const pending = updater.updateServerConfig?.(name, config);
	if (pending) await pending.catch(() => {});
	await manager.restartServer(name);
	return true;
}

async function setup(pi: ExtensionAPI, args: CommandArgs, ctx: ExtensionCommandContext): Promise<void> {
	const rawUrl = args.url ?? (await ctx.ui.input("Vikunja URL", "https://vikunja.example"));
	if (!rawUrl?.trim()) return;
	const instance = normalizeInstance(rawUrl);

	const info = await fetchInstanceInfo(instance);
	if (info.supportsMcp === false) {
		ctx.ui.notify(`Vikunja ${info.version} has no MCP server; 2.7.0 or newer is required.`, "error");
		return;
	}
	if (info.supportsMcp === undefined) {
		ctx.ui.notify(`Unrecognized Vikunja version "${info.version}"; trying the MCP endpoint anyway.`, "warning");
	}

	let scope = args.scope;
	if (!scope) {
		const choice = await ctx.ui.select("Where should omp load the Vikunja server?", [SCOPE_USER, SCOPE_PROJECT]);
		if (!choice) return;
		scope = choice === SCOPE_PROJECT ? "project" : "user";
	}

	const provider = credentialProvider(args.name);
	let tokenMode = args.tokenMode;
	if (!tokenMode) {
		const ompOption = {
			label: TOKEN_OMP,
			description: `Saved in omp's credential store as "${provider}"; mcp.json runs omp token to read it`,
		};
		const envOption = {
			label: TOKEN_ENV,
			description: `mcp.json references \${${args.envVar}}; omp must be started with it set`,
		};
		const choice = await ctx.ui.select("How should omp get the token?", [ompOption, envOption]);
		if (!choice) return;
		tokenMode = choice === TOKEN_ENV ? "env" : "omp";
	}

	const envToken = tokenMode === "env" ? process.env[args.envVar]?.trim() : undefined;
	let token = envToken;
	if (!token) {
		const where = info.frontendUrl ?? instance.baseUrl;
		const typed = await ctx.ui.input(`Vikunja MCP token (create one at ${where} → Settings → MCP)`, "paste the token", {
			secret: true,
		});
		token = typed?.trim().replace(/^Bearer\s+/i, "");
		if (!token) return;
	} else {
		ctx.ui.notify(`Using the token from $${args.envVar}`, "info");
	}

	const probe = await probeMcp(instance.endpoint, token);

	const filePath = configPath(scope, ctx);
	const existing = (await readConfigFile(filePath)).mcpServers?.[args.name];
	if (existing) {
		const replace = await ctx.ui.confirm(
			`Replace the "${args.name}" MCP server?`,
			`${filePath} already defines it (${String(existing.url ?? existing.command ?? "unknown target")}).`,
		);
		if (!replace) return;
	}

	const source: TokenSource = tokenMode === "env" ? { kind: "env", variable: args.envVar } : { kind: "omp", provider };
	if (tokenMode === "omp") {
		await ctx.modelRegistry.authStorage.credentials.set(provider, { type: "api_key", key: token, source: "login" });
	}
	const serverConfig = buildServerConfig(instance.endpoint, source);
	const wasDisabled = await upsertServer(filePath, args.name, serverConfig);
	let loaded = false;
	let loadError: string | undefined;
	if (tokenMode === "omp" || envToken) {
		try {
			loaded = await activateServer(MCPManager.instance(), args.name, serverConfig);
		} catch (error) {
			loadError = errorMessage(error);
		}
	}

	const lines = [
		`Vikunja ${info.version} MCP connected as "${args.name}"`,
		`  endpoint: ${instance.endpoint}`,
		`  config:   ${filePath}`,
		`  token:    ${tokenMode === "env" ? `$${args.envVar}` : `OMP credentials (${provider})`}`,
		`  tools:    ${probe.tools.length}${probe.tools.length ? ` (${probe.tools.join(", ")})` : ""}`,
	];
	if (wasDisabled) lines.push(`Removed "${args.name}" from disabledServers in ${filePath}.`);
	if (tokenMode === "env" && !envToken) {
		lines.push(`Set ${args.envVar} in the environment that launches omp, then restart omp:`);
		lines.push(`  export ${args.envVar}='<token>'`);
	} else if (loaded) {
		lines.push(`"${args.name}" is loaded in this session.`);
	} else {
		if (loadError) lines.push(`Could not load "${args.name}" into this session: ${loadError}`);
		lines.push("Run /mcp reload to load its tools into this session.");
		suggestReload(ctx);
	}
	report(pi, lines);
}

async function status(pi: ExtensionAPI, args: CommandArgs, ctx: ExtensionCommandContext): Promise<void> {
	const lines: string[] = [];
	for (const scope of ["project", "user"] as const) {
		const filePath = configPath(scope, ctx);
		let file: McpConfigFile;
		try {
			file = await readConfigFile(filePath);
		} catch (error) {
			lines.push(`${scope}: ${errorMessage(error)}`);
			continue;
		}
		const entry = file.mcpServers?.[args.name];
		if (!entry) continue;
		const url = typeof entry.url === "string" ? entry.url : undefined;
		const source = describeToken(entry);
		let token: string | undefined;
		if (source?.kind === "omp") {
			token = await ctx.modelRegistry.authStorage.keys.get(source.provider, ctx.sessionManager.getSessionId());
		} else if (source) {
			token = resolveToken(source, process.env);
		}
		lines.push(`${scope}: "${args.name}" in ${filePath}`);
		lines.push(`  endpoint: ${url ?? "(none)"}`);
		lines.push(`  token:    ${describeTokenSource(source, token)}`);
		if (entry.enabled === false) lines.push("  disabled: enabled is false");
		if (file.disabledServers?.includes(args.name)) lines.push("  disabled: listed in disabledServers");
		if (!url || !instanceFromEndpoint(url)) {
			lines.push("  check:    not a Vikunja MCP endpoint URL");
			continue;
		}
		if (!token) {
			lines.push("  check:    skipped, no token available");
			continue;
		}
		try {
			const probe = await probeMcp(url, token);
			lines.push(`  check:    ok, ${probe.tools.length} tools`);
		} catch (error) {
			lines.push(`  check:    failed: ${errorMessage(error)}`);
		}
	}
	if (lines.length === 0) {
		ctx.ui.notify(`No "${args.name}" MCP server configured. Run /vikunja setup.`, "info");
		return;
	}
	report(pi, lines);
}

async function remove(args: CommandArgs, ctx: ExtensionCommandContext): Promise<void> {
	let scope = args.scope;
	if (!scope) {
		const found: Scope[] = [];
		for (const candidate of ["user", "project"] as const) {
			if ((await readConfigFile(configPath(candidate, ctx))).mcpServers?.[args.name]) found.push(candidate);
		}
		if (found.length === 0) {
			ctx.ui.notify(`No "${args.name}" MCP server configured.`, "info");
			return;
		}
		if (found.length === 1) scope = found[0];
		else {
			const choice = await ctx.ui.select(`Remove "${args.name}" from which config?`, [SCOPE_USER, SCOPE_PROJECT]);
			if (!choice) return;
			scope = choice === SCOPE_PROJECT ? "project" : "user";
		}
	}
	const filePath = configPath(scope, ctx);
	const source = describeToken((await readConfigFile(filePath)).mcpServers?.[args.name] ?? {});
	if (!(await ctx.ui.confirm(`Remove the "${args.name}" MCP server?`, filePath))) return;
	if (!(await removeServer(filePath, args.name))) {
		ctx.ui.notify(`"${args.name}" is not in ${filePath}.`, "info");
		return;
	}
	let message = `Removed "${args.name}" from ${filePath}. Run /mcp reload.`;
	if (source?.kind === "omp" && !(await credentialStillReferenced(args.name, source.provider, ctx))) {
		try {
			await ctx.modelRegistry.authStorage.credentials.remove(source.provider);
			message += ` Removed OMP credential "${source.provider}".`;
		} catch (error) {
			message += ` Could not remove OMP credential "${source.provider}": ${errorMessage(error)}.`;
		}
	}
	message += " The token still works in Vikunja until you delete it in Vikunja → Settings → MCP.";
	ctx.ui.notify(message, "info");
	suggestReload(ctx);
}

export default function vikunjaMcp(pi: ExtensionAPI): void {
	pi.setLabel("Vikunja MCP");
	pi.registerCommand("vikunja", {
		description: "Set up, check, or remove the Vikunja MCP server",
		getArgumentCompletions: (prefix) => {
			if (/\s/.test(prefix)) return null;
			const items = SUBCOMMANDS.filter((item) => item.value.startsWith(prefix));
			return items.length ? items : null;
		},
		handler: async (input, ctx) => {
			try {
				const args = parseArgs(input);
				if (args.sub === "status") await status(pi, args, ctx);
				else if (args.sub === "remove") await remove(args, ctx);
				else await setup(pi, args, ctx);
			} catch (error) {
				ctx.ui.notify(`Vikunja: ${errorMessage(error)}`, "error");
			}
		},
	});
}
