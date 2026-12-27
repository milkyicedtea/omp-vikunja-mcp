/**
 * Vikunja MCP helpers: instance URL handling, version check, MCP handshake probe,
 * and read-modify-write of omp `mcp.json` files. No omp runtime imports here so the
 * module stays unit-testable.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

/** Vikunja release that introduced the MCP server. */
export const MIN_VERSION: Version = [2, 7, 0];
export const MCP_PATH = "/api/v2/mcp";
export const DEFAULT_SERVER_NAME = "vikunja";
export const DEFAULT_TOKEN_ENV = "VIKUNJA_MCP_TOKEN";
export const CREDENTIAL_PROVIDER_PREFIX = "vikunja-mcp";
export const MCP_SCHEMA_URL =
	"https://raw.githubusercontent.com/can1357/oh-my-pi/main/packages/coding-agent/src/config/mcp-schema.json";

/** omp credential-store provider id for an MCP server entry. */
export function credentialProvider(serverName: string): string {
	return serverName === DEFAULT_SERVER_NAME
		? CREDENTIAL_PROVIDER_PREFIX
		: `${CREDENTIAL_PROVIDER_PREFIX}-${serverName.toLowerCase()}`;
}

const PROBE_PROTOCOL_VERSION = "2025-06-18";
const REQUEST_TIMEOUT_MS = 15_000;

export type Version = [number, number, number];

export interface Instance {
	/** Base URL without trailing slash, e.g. `https://vikunja.example` or `https://host/vikunja`. */
	baseUrl: string;
	/** Streamable HTTP endpoint, `${baseUrl}/api/v2/mcp`. */
	endpoint: string;
}

/**
 * Accepts what users paste: a bare host, the frontend URL, an `/api/v1` URL, or the MCP endpoint itself.
 * Defaults to https when no scheme is given.
 */
export function normalizeInstance(input: string): Instance {
	let raw = input.trim();
	if (!raw) throw new Error("Vikunja URL is empty");
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
	const url = new URL(raw);
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new Error(`Unsupported URL scheme: ${url.protocol}`);
	}
	const basePath = url.pathname.replace(/\/+$/, "").replace(/\/api\/v\d+(?:\/.*)?$/, "");
	const baseUrl = `${url.origin}${basePath}`;
	return { baseUrl, endpoint: `${baseUrl}${MCP_PATH}` };
}

/** Derives the instance from a configured endpoint URL; `undefined` when it is not a Vikunja MCP URL. */
export function instanceFromEndpoint(endpoint: string): Instance | undefined {
	if (!endpoint.replace(/\/+$/, "").endsWith(MCP_PATH)) return undefined;
	try {
		return normalizeInstance(endpoint);
	} catch {
		return undefined;
	}
}

export function parseVersion(version: string): Version | undefined {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
	if (!match) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(a: Version, b: Version): number {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return 0;
}

export interface InstanceInfo {
	version: string;
	frontendUrl?: string;
	/** `false` below 2.7.0; `undefined` when the version string is not semver (unstable builds). */
	supportsMcp: boolean | undefined;
}

export async function fetchInstanceInfo(instance: Instance, signal?: AbortSignal): Promise<InstanceInfo> {
	const url = `${instance.baseUrl}/api/v1/info`;
	let res: Response;
	try {
		res = await fetch(url, { signal: withTimeout(signal), headers: { Accept: "application/json" } });
	} catch (error) {
		throw new Error(`Cannot reach ${url}: ${errorMessage(error)}`);
	}
	if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}; is this a Vikunja instance?`);
	let body: { version?: unknown; frontend_url?: unknown };
	try {
		body = (await res.json()) as typeof body;
	} catch {
		throw new Error(`${url} did not return JSON; is this a Vikunja instance?`);
	}
	if (typeof body.version !== "string") throw new Error(`${url} has no version field; is this a Vikunja instance?`);
	const parsed = parseVersion(body.version);
	return {
		version: body.version,
		frontendUrl: typeof body.frontend_url === "string" && body.frontend_url ? body.frontend_url : undefined,
		supportsMcp: parsed ? compareVersions(parsed, MIN_VERSION) >= 0 : undefined,
	};
}

// ---------------------------------------------------------------------------
// MCP probe
// ---------------------------------------------------------------------------

export interface ProbeResult {
	serverName?: string;
	serverVersion?: string;
	protocolVersion?: string;
	tools: string[];
}

export class ProbeError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "ProbeError";
	}
}

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id?: number | string | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

/**
 * Runs `initialize` → `notifications/initialized` → `tools/list` (all pages) against the
 * endpoint with the token, then closes the MCP session. Proves the URL, the token, and the
 * token's MCP → Access permission in one go.
 */
export async function probeMcp(endpoint: string, token: string, signal?: AbortSignal): Promise<ProbeResult> {
	const session: RpcSession = { endpoint, token, nextId: 1 };
	try {
		const init = (await rpc(
			session,
			"initialize",
			{
				protocolVersion: PROBE_PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "omp-vikunja-mcp", version: "0.2.0" },
			},
			signal,
		)) as { protocolVersion?: string; serverInfo?: { name?: string; version?: string } };
		session.protocolVersion = init.protocolVersion;
		await notify(session, "notifications/initialized", signal);

		const tools: string[] = [];
		let cursor: string | undefined;
		do {
			const page = (await rpc(session, "tools/list", cursor ? { cursor } : {}, signal)) as {
				tools?: { name: string }[];
				nextCursor?: string;
			};
			for (const tool of page.tools ?? []) tools.push(tool.name);
			cursor = page.nextCursor || undefined;
		} while (cursor);

		return {
			serverName: init.serverInfo?.name,
			serverVersion: init.serverInfo?.version,
			protocolVersion: init.protocolVersion,
			tools,
		};
	} finally {
		if (session.sessionId) {
			await fetch(endpoint, { method: "DELETE", headers: sessionHeaders(session), signal: withTimeout(signal) }).catch(
				() => {},
			);
		}
	}
}

interface RpcSession {
	endpoint: string;
	token: string;
	nextId: number;
	sessionId?: string;
	protocolVersion?: string;
}

function sessionHeaders(session: RpcSession): Record<string, string> {
	const headers: Record<string, string> = { Authorization: `Bearer ${session.token}` };
	if (session.sessionId) headers["Mcp-Session-Id"] = session.sessionId;
	if (session.protocolVersion) headers["MCP-Protocol-Version"] = session.protocolVersion;
	return headers;
}

async function post(session: RpcSession, body: unknown, signal?: AbortSignal): Promise<Response> {
	let res: Response;
	try {
		res = await fetch(session.endpoint, {
			method: "POST",
			headers: {
				...sessionHeaders(session),
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify(body),
			signal: withTimeout(signal),
		});
	} catch (error) {
		throw new ProbeError(`Cannot reach ${session.endpoint}: ${errorMessage(error)}`);
	}
	if (!res.ok) throw new ProbeError(await describeHttpFailure(res), res.status);
	const sessionId = res.headers.get("mcp-session-id");
	if (sessionId) session.sessionId = sessionId;
	return res;
}

async function rpc(session: RpcSession, method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
	const id = session.nextId++;
	const res = await post(session, { jsonrpc: "2.0", id, method, params }, signal);
	const contentType = res.headers.get("content-type") ?? "";
	const text = await res.text();
	const messages = contentType.includes("text/event-stream") ? parseSseMessages(text) : [JSON.parse(text) as unknown];
	const response = messages
		.flat()
		.find((m): m is JsonRpcResponse => typeof m === "object" && m !== null && (m as JsonRpcResponse).id === id);
	if (!response) throw new ProbeError(`${method}: no JSON-RPC response in reply`);
	if (response.error) throw new ProbeError(`${method}: ${response.error.message} (code ${response.error.code})`);
	return response.result;
}

async function notify(session: RpcSession, method: string, signal?: AbortSignal): Promise<void> {
	const res = await post(session, { jsonrpc: "2.0", method }, signal);
	await res.body?.cancel();
}

/** Extracts JSON payloads from `data:` lines of an SSE body (multi-line data joined per event). */
export function parseSseMessages(body: string): unknown[] {
	const messages: unknown[] = [];
	for (const event of body.split(/\r?\n\r?\n/)) {
		const data = event
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).replace(/^ /, ""))
			.join("\n");
		if (!data) continue;
		try {
			messages.push(JSON.parse(data));
		} catch {
			// Non-JSON keepalive/comment payloads carry no JSON-RPC message.
		}
	}
	return messages;
}

async function describeHttpFailure(res: Response): Promise<string> {
	let detail = "";
	try {
		const body = (await res.json()) as { message?: unknown };
		if (typeof body.message === "string") detail = `: ${body.message}`;
	} catch {
		// Body is not JSON; status alone describes it.
	}
	switch (res.status) {
		case 401:
			return `Token rejected (HTTP 401${detail}). Check that it is not expired or deleted.`;
		case 403:
			return `Token not allowed (HTTP 403${detail}). It needs the MCP → Access permission.`;
		case 404:
			return `No MCP endpoint at ${res.url} (HTTP 404). Vikunja 2.7.0 or newer is required.`;
		default:
			return `MCP endpoint answered HTTP ${res.status}${detail}`;
	}
}

// ---------------------------------------------------------------------------
// omp mcp.json
// ---------------------------------------------------------------------------

export interface HttpServerConfig {
	type: "http";
	url: string;
	headers?: Record<string, string>;
	[key: string]: unknown;
}

export interface McpConfigFile {
	$schema?: string;
	mcpServers?: Record<string, Record<string, unknown>>;
	disabledServers?: string[];
	enabledServers?: string[];
	[key: string]: unknown;
}

export type TokenSource = { kind: "omp"; provider: string } | { kind: "env"; variable: string };
/** Token source found in an existing config; inline is accepted only for legacy entries. */
export type ConfiguredToken = TokenSource | { kind: "inline"; token: string };

export function buildServerConfig(endpoint: string, token: TokenSource): HttpServerConfig {
	let authorization: string;
	if (token.kind === "omp") {
		if (!/^[a-z0-9][a-z0-9._-]*$/.test(token.provider)) {
			throw new Error(`Invalid credential provider: ${token.provider}`);
		}
		authorization = `!printf 'Bearer %s' "$(omp token ${token.provider})"`;
	} else {
		authorization = `Bearer \${${token.variable}}`;
	}
	return { type: "http", url: endpoint, headers: { Authorization: authorization } };
}

/** How a configured entry supplies its token. `undefined` when there is no bearer header. */
export function describeToken(config: Record<string, unknown>): ConfiguredToken | undefined {
	const headers = config.headers as Record<string, unknown> | undefined;
	if (!headers) return undefined;
	const auth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
	if (typeof auth !== "string") return undefined;
	const value = auth.trim();
	const omp = /^!\s*printf 'Bearer %s' "\$\(omp token ([a-z0-9][a-z0-9._-]*)\)"$/.exec(value);
	if (omp) return { kind: "omp", provider: omp[1] };
	const match = /^Bearer\s+(.+)$/i.exec(value);
	if (!match) return undefined;
	const env = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}$/.exec(match[1]);
	return env ? { kind: "env", variable: env[1] } : { kind: "inline", token: match[1] };
}

/** Token value as omp would send it: env references resolved against `env`; OMP credentials are resolved by the caller. */
export function resolveToken(source: ConfiguredToken, env: Record<string, string | undefined>): string | undefined {
	if (source.kind === "inline") return source.token;
	if (source.kind === "env") return env[source.variable] || undefined;
	return undefined;
}

export async function readConfigFile(filePath: string): Promise<McpConfigFile> {
	let content: string;
	try {
		content = await fs.readFile(filePath, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	if (!content.trim()) return {};
	try {
		const parsed = JSON.parse(content) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
		return parsed as McpConfigFile;
	} catch (error) {
		throw new Error(`${filePath} is not valid JSON (${errorMessage(error)}); fix or remove it first`);
	}
}

/** Atomic write (temp file + rename), owner-only permissions since the file may hold a token. */
async function writeConfigFile(filePath: string, config: McpConfigFile): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const ordered: McpConfigFile = { $schema: config.$schema ?? MCP_SCHEMA_URL, ...config };
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	try {
		await fs.writeFile(tmp, `${JSON.stringify(ordered, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
		await fs.rename(tmp, filePath);
	} catch (error) {
		await fs.rm(tmp, { force: true });
		throw error;
	}
}

/**
 * Sets `mcpServers[name]`, keeping every other entry and top-level key. Also drops `name`
 * from `disabledServers`, since a server the user just set up should connect.
 * @returns whether `name` was listed in `disabledServers`
 */
export async function upsertServer(filePath: string, name: string, server: HttpServerConfig): Promise<boolean> {
	const config = await readConfigFile(filePath);
	config.mcpServers = { ...config.mcpServers, [name]: server };
	const wasDisabled = config.disabledServers?.includes(name) ?? false;
	if (wasDisabled) config.disabledServers = config.disabledServers?.filter((n) => n !== name);
	await writeConfigFile(filePath, config);
	return wasDisabled;
}

/** @returns whether an entry was removed */
export async function removeServer(filePath: string, name: string): Promise<boolean> {
	const config = await readConfigFile(filePath);
	if (!config.mcpServers || !(name in config.mcpServers)) return false;
	const { [name]: _removed, ...rest } = config.mcpServers;
	config.mcpServers = rest;
	await writeConfigFile(filePath, config);
	return true;
}

// ---------------------------------------------------------------------------

function withTimeout(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
