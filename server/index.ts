#!/usr/bin/env node
// godot-helpers MCP server (stdio transport, JSON-RPC 2.0, newline-delimited).
// Run by Vibe per mcp.json with PLUGIN_ROOT and PLUGIN_DATA in the environment.
import { createInterface } from "node:readline";
import { resolveContext } from "./context.ts";
import { advisePrepareTool } from "./tools/advise.ts";
import { bashTool } from "./tools/bash.ts";
import { pingTool, statusTool } from "./tools/basic.ts";
import { memoryTools } from "./tools/memory.ts";
import { adviseRouteTool, routeClassifyTool, skillsUpdateTool } from "./tools/skills.ts";
import { docpassFinishTool, docpassStartTool, reviewCommentTool, reviewDoneTool, reviewFinalizeTool, reviewListTool, reviewOpenTool, reviewPrepareTool } from "./tools/review.ts";
import { type ToolDef, err, type ToolResult } from "./tools/util.ts";

const SERVER_INFO = { name: "godot-helpers", version: "0.1.0" };
const FALLBACK_PROTOCOL_VERSION = "2025-06-18";

const TOOLS: ToolDef[] = [
	pingTool,
	statusTool,
	bashTool,
	...memoryTools,
	reviewPrepareTool,
	reviewListTool,
	reviewOpenTool,
	reviewCommentTool,
	reviewDoneTool,
	reviewFinalizeTool,
	docpassStartTool,
	docpassFinishTool,
	advisePrepareTool,
	skillsUpdateTool,
	routeClassifyTool,
	adviseRouteTool,
];

function send(msg: Record<string, unknown>): void {
	process.stdout.write(JSON.stringify(msg) + "\n");
}

function result(id: unknown, res: unknown): void {
	send({ jsonrpc: "2.0", id, result: res });
}

function error(id: unknown, code: number, message: string): void {
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

function toMcpResult(r: ToolResult): unknown {
	return { content: r.content, isError: r.isError ?? false };
}

async function handle(msg: { id?: unknown; method?: string; params?: Record<string, unknown> }): Promise<void> {
	switch (msg.method) {
		case "initialize":
			result(msg.id, {
				protocolVersion: (msg.params?.protocolVersion as string) ?? FALLBACK_PROTOCOL_VERSION,
				capabilities: { tools: { listChanged: false } },
				serverInfo: SERVER_INFO,
			});
			return;
		case "ping":
			result(msg.id, {});
			return;
		case "tools/list":
			result(msg.id, {
				tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
			});
			return;
		case "tools/call": {
			const name = msg.params?.name as string;
			const tool = TOOLS.find((t) => t.name === name);
			if (!tool) {
				error(msg.id, -32602, `unknown tool: ${name}`);
				return;
			}
			const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
			try {
				const cwd = typeof args.cwd === "string" && args.cwd ? args.cwd : process.cwd();
				const ctx = await resolveContext(cwd);
				const r = await tool.run(args, ctx);
				result(msg.id, toMcpResult(r));
			} catch (e) {
				process.stderr.write(`[godot-helpers] tool ${name} failed: ${(e as Error).stack ?? (e as Error).message}\n`);
				result(msg.id, toMcpResult(err((e as Error).message)));
			}
			return;
		}
		default:
			if (msg.id !== undefined && msg.id !== null) error(msg.id, -32601, `method not found: ${msg.method}`);
	}
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
	try {
		msg = JSON.parse(trimmed);
	} catch {
		return; // not JSON: nothing sensible to answer (notifications have no id)
	}
	void handle(msg);
});
