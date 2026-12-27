import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { activateServer, parseArgs, type ServerActivator } from "../src/index";
import {
	buildServerConfig,
	credentialProvider,
	describeToken,
	fetchInstanceInfo,
	normalizeInstance,
	parseSseMessages,
	probeMcp,
	readConfigFile,
	removeServer,
	upsertServer,
} from "../src/vikunja";

describe("normalizeInstance", () => {
	test.each([
		["vk.example.com", "https://vk.example.com"],
		["https://vk.example.com/", "https://vk.example.com"],
		["https://vk.example.com/api/v1", "https://vk.example.com"],
		["https://vk.example.com/api/v2/mcp", "https://vk.example.com"],
		["https://vk.example.com/api/v1/info", "https://vk.example.com"],
		["http://localhost:3456", "http://localhost:3456"],
		["https://example.com/vikunja/", "https://example.com/vikunja"],
		["  https://example.com/vikunja/api/v2/mcp  ", "https://example.com/vikunja"],
	])("%s", (input, baseUrl) => {
		expect(normalizeInstance(input)).toEqual({ baseUrl, endpoint: `${baseUrl}/api/v2/mcp` });
	});

	test("rejects non-http schemes and empty input", () => {
		expect(() => normalizeInstance("ftp://vk.example.com")).toThrow("Unsupported URL scheme");
		expect(() => normalizeInstance("   ")).toThrow("empty");
	});
});

describe("parseSseMessages", () => {
	test("reads JSON events, joins multi-line data, skips keepalives", () => {
		const body =
			'event: message\ndata: {"jsonrpc":"2.0","id":1,\ndata: "result":{}}\n\n: ping\n\ndata: not-json\n\ndata: {"a":2}\r\n\r\n';
		expect(parseSseMessages(body)).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }, { a: 2 }]);
	});
});

describe("token header", () => {
	test("round-trips OMP credential and env sources", () => {
		const omp = buildServerConfig("https://x/api/v2/mcp", { kind: "omp", provider: "vikunja-mcp" });
		expect(omp.headers).toEqual({ Authorization: "!printf 'Bearer %s' \"$(omp token vikunja-mcp)\"" });
		expect(describeToken(omp)).toEqual({ kind: "omp", provider: "vikunja-mcp" });

		const env = buildServerConfig("https://x/api/v2/mcp", { kind: "env", variable: "VK_TOKEN" });
		// biome-ignore lint/suspicious/noTemplateCurlyInString: omp's mcp.json env placeholder, not a template
		expect(env.headers).toEqual({ Authorization: "Bearer ${VK_TOKEN}" });
		expect(describeToken(env)).toEqual({ kind: "env", variable: "VK_TOKEN" });
	});

	test("recognizes legacy inline bearer headers and matches header names case-insensitively", () => {
		expect(describeToken({ headers: { authorization: "bearer t" } })).toEqual({ kind: "inline", token: "t" });
		expect(describeToken({ headers: { "X-Other": "1" } })).toBeUndefined();
	});

	test("rejects an unsafe credential provider id", () => {
		expect(() => buildServerConfig("https://x/api/v2/mcp", { kind: "omp", provider: "bad;id" })).toThrow(
			"Invalid credential provider",
		);
	});
});

describe("credentialProvider", () => {
	test("maps server names to lowercase omp credential provider ids", () => {
		expect(credentialProvider("vikunja")).toBe("vikunja-mcp");
		expect(credentialProvider("Work")).toBe("vikunja-mcp-work");
	});
});

describe("activateServer", () => {
	const config = buildServerConfig("https://x/api/v2/mcp", { kind: "omp", provider: "vikunja-mcp" });

	test("reports when no MCP manager is live", async () => {
		expect(await activateServer(undefined, "vikunja", config)).toBe(false);
	});

	test("mounts and replaces servers in the live manager", async () => {
		const calls: string[] = [];
		const manager: ServerActivator = {
			listServers: () => [],
			mountServer: async (name, serverConfig, options) => {
				expect(serverConfig).toBe(config);
				calls.push(`mount:${name}:${options?.replace === true}`);
			},
			restartServer: async (name) => {
				calls.push(`restart:${name}`);
			},
		};
		expect(await activateServer(manager, "vikunja", config)).toBe(true);
		expect(calls).toEqual(["mount:vikunja:false"]);

		calls.length = 0;
		const mounted: ServerActivator = { ...manager, listServers: () => [{ name: "vikunja", origin: "mounted" }] };
		expect(await activateServer(mounted, "vikunja", config)).toBe(true);
		expect(calls).toEqual(["mount:vikunja:true"]);
	});

	test("updates and restarts an existing configured server", async () => {
		const calls: string[] = [];
		const manager: ServerActivator & {
			updateServerConfig: (name: string, serverConfig: typeof config) => Promise<void>;
		} = {
			listServers: () => [{ name: "vikunja", origin: "config" }],
			mountServer: async () => {
				throw new Error("mount should not be called");
			},
			updateServerConfig: async (name, serverConfig) => {
				expect(serverConfig).toBe(config);
				calls.push(`update:${name}`);
			},
			restartServer: async (name) => {
				calls.push(`restart:${name}`);
			},
		};
		expect(await activateServer(manager, "vikunja", config)).toBe(true);
		expect(calls).toEqual(["update:vikunja", "restart:vikunja"]);
	});
});

describe("parseArgs", () => {
	test("defaults to setup", () => {
		expect(parseArgs("")).toMatchObject({ sub: "setup", name: "vikunja", envVar: "VIKUNJA_MCP_TOKEN" });
	});

	test("reads flags in any order", () => {
		expect(parseArgs("setup --project vk.example.com --env=VK --name work")).toEqual({
			sub: "setup",
			url: "vk.example.com",
			scope: "project",
			tokenMode: "env",
			envVar: "VK",
			name: "work",
		});
		expect(parseArgs("remove --user")).toMatchObject({ sub: "remove", scope: "user" });
		expect(parseArgs("setup --omp")).toMatchObject({ sub: "setup", tokenMode: "omp" });
	});

	test("rejects unknown and malformed options", () => {
		expect(() => parseArgs("setup --bogus")).toThrow("Unknown option");
		expect(() => parseArgs("setup --inline")).toThrow("Unknown option");
		expect(() => parseArgs("setup --env=1BAD")).toThrow("Invalid environment variable");
		expect(() => parseArgs("setup --name")).toThrow("--name");
		expect(() => parseArgs("setup a b")).toThrow("Unexpected argument");
	});
});

describe("mcp.json editing", () => {
	let dir: string;
	let file: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "vk-mcp-"));
		file = path.join(dir, "nested", "mcp.json");
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	test("creates the file with schema and owner-only mode", async () => {
		await upsertServer(
			file,
			"vikunja",
			buildServerConfig("https://x/api/v2/mcp", { kind: "omp", provider: "vikunja-mcp" }),
		);
		const config = await readConfigFile(file);
		expect(config.$schema).toContain("mcp-schema.json");
		expect(config.mcpServers?.vikunja).toMatchObject({ type: "http", url: "https://x/api/v2/mcp" });
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
	});

	test("keeps other servers and keys, re-enables a disabled entry", async () => {
		await fs.mkdir(path.dirname(file), { recursive: true });
		const original = {
			mcpServers: { other: { command: "x" }, vikunja: { type: "http", url: "https://old/api/v2/mcp" } },
			disabledServers: ["vikunja", "keep"],
			enabledServers: ["e"],
		};
		await fs.writeFile(file, JSON.stringify(original));
		const wasDisabled = await upsertServer(
			file,
			"vikunja",
			buildServerConfig("https://new/api/v2/mcp", { kind: "env", variable: "T" }),
		);
		expect(wasDisabled).toBe(true);
		const config = await readConfigFile(file);
		expect(config.mcpServers?.other).toEqual({ command: "x" });
		expect(config.mcpServers?.vikunja?.url).toBe("https://new/api/v2/mcp");
		expect(config.disabledServers).toEqual(["keep"]);
		expect(config.enabledServers).toEqual(["e"]);

		expect(await removeServer(file, "vikunja")).toBe(true);
		expect(await removeServer(file, "vikunja")).toBe(false);
		expect((await readConfigFile(file)).mcpServers).toEqual({ other: { command: "x" } });
	});

	test("refuses to overwrite invalid JSON", async () => {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, "{ broken");
		await expect(
			upsertServer(file, "vikunja", buildServerConfig("https://x", { kind: "omp", provider: "vikunja-mcp" })),
		).rejects.toThrow("not valid JSON");
		expect(await fs.readFile(file, "utf-8")).toBe("{ broken");
	});
});

describe("against a fake Vikunja", () => {
	const seen: { method: string; session?: string | null; auth?: string | null }[] = [];
	let server: Bun.Server<undefined>;
	let base: string;
	let version = "v2.8.0";
	let sse = false;

	beforeEach(() => {
		seen.length = 0;
		server = Bun.serve({
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === "/api/v1/info") return Response.json({ version, frontend_url: `${base}/` });
				if (url.pathname !== "/api/v2/mcp") return new Response("nope", { status: 404 });
				const auth = req.headers.get("authorization");
				if (auth !== "Bearer good") return Response.json({ code: 11, message: "invalid token" }, { status: 401 });
				if (req.method === "DELETE") {
					seen.push({ method: "DELETE", session: req.headers.get("mcp-session-id") });
					return new Response(null, { status: 200 });
				}
				const msg = (await req.json()) as { id?: number; method: string; params?: { cursor?: string } };
				seen.push({ method: msg.method, session: req.headers.get("mcp-session-id"), auth });
				if (msg.id === undefined) return new Response(null, { status: 202 });
				let result: unknown;
				if (msg.method === "initialize") {
					result = {
						protocolVersion: "2025-06-18",
						serverInfo: { name: "vikunja", version: "2.8.0" },
						capabilities: {},
					};
				} else if (msg.method === "tools/list") {
					result = msg.params?.cursor
						? { tools: [{ name: "create_task" }] }
						: { tools: [{ name: "list_tasks" }], nextCursor: "p2" };
				}
				const payload = { jsonrpc: "2.0", id: msg.id, result };
				const headers = { "Mcp-Session-Id": "s1" };
				return sse
					? new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
							headers: { ...headers, "Content-Type": "text/event-stream" },
						})
					: Response.json(payload, { headers });
			},
		});
		base = `http://localhost:${server.port}`;
		version = "v2.8.0";
		sse = false;
	});
	afterEach(() => server.stop(true));

	test("version gate", async () => {
		expect((await fetchInstanceInfo(normalizeInstance(base))).supportsMcp).toBe(true);
		version = "v2.6.3";
		expect((await fetchInstanceInfo(normalizeInstance(base))).supportsMcp).toBe(false);
		version = "unstable";
		expect((await fetchInstanceInfo(normalizeInstance(base))).supportsMcp).toBeUndefined();
	});

	test.each([false, true])("probe handshake, paging, session close (sse=%p)", async (useSse) => {
		sse = useSse;
		const result = await probeMcp(`${base}/api/v2/mcp`, "good");
		expect(result.tools).toEqual(["list_tasks", "create_task"]);
		expect(result.serverVersion).toBe("2.8.0");
		expect(seen.map((s) => s.method)).toEqual([
			"initialize",
			"notifications/initialized",
			"tools/list",
			"tools/list",
			"DELETE",
		]);
		expect(seen.slice(1).every((s) => s.session === "s1")).toBe(true);
	});

	test("bad token and missing endpoint give actionable errors", async () => {
		await expect(probeMcp(`${base}/api/v2/mcp`, "bad")).rejects.toThrow("Token rejected (HTTP 401: invalid token)");
		await expect(probeMcp(`${base}/api/v9/mcp`, "good")).rejects.toThrow("Vikunja 2.7.0 or newer");
	});
});
