// Tool definition shape and result helpers for the MCP server.
import type { SessionContext } from "../context.ts";

export interface ToolResult {
	content: { type: "text"; text: string }[];
	isError?: boolean;
}

export interface ToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	run(args: Record<string, unknown>, ctx: SessionContext): Promise<ToolResult>;
}

export function text(s: string): ToolResult {
	return { content: [{ type: "text", text: s }] };
}

export function json(data: unknown): ToolResult {
	return text(JSON.stringify(data, null, 2));
}

export function err(s: string): ToolResult {
	return { content: [{ type: "text", text: s }], isError: true };
}

export function str(args: Record<string, unknown>, key: string, fallback = ""): string {
	return typeof args[key] === "string" ? (args[key] as string) : fallback;
}

export function strArray(args: Record<string, unknown>, key: string): string[] | undefined {
	const v = args[key];
	return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
}

export function num(args: Record<string, unknown>, key: string): number | undefined {
	return typeof args[key] === "number" && Number.isFinite(args[key]) ? (args[key] as number) : undefined;
}

export function bool(args: Record<string, unknown>, key: string, fallback = false): boolean {
	return typeof args[key] === "boolean" ? (args[key] as boolean) : fallback;
}

/** Every repo-scoped tool starts with the session cwd; resolve it once. */
export const CWD_SCHEMA = {
	type: "object",
	properties: {
		cwd: { type: "string", description: "The session's current working directory (the project root you are working in)." },
	},
	required: ["cwd"],
} as const;
