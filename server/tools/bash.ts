// The sandboxed bash tool: the only shell the model should use inside a Godot repository.
// Every command goes through the allowlist (fail closed) and bubblewrap; if the sandbox cannot start,
// the command is refused rather than run unsandboxed.
import { requireGodot, sandboxOptions, type SessionContext } from "../context.ts";
import { CommandRefused, probeSandbox, runSandboxed } from "../core/security/sandbox.ts";
import { CWD_SCHEMA, type ToolDef, err, json, num, str } from "./util.ts";

export const bashTool: ToolDef = {
	name: "bash",
	description:
		"Run one shell command inside a Godot repository. The command must pass a read-only allowlist (ls, cat, grep, find, read-only git, gdlint, gdformat --check, the configured make targets, pre-commit run; pipelines with | are fine, no ; && redirections or $(...)) and runs in a throwaway bubblewrap sandbox: no network, no sockets, and any file writes are discarded. Use this instead of the built-in bash tool in a Godot repository.",
	inputSchema: {
		...CWD_SCHEMA,
		properties: {
			...CWD_SCHEMA.properties,
			command: { type: "string", description: "The command to run." },
			timeoutSeconds: { type: "integer", minimum: 1, maximum: 3600 },
		},
		required: ["cwd", "command"],
	},
	async run(args, ctx: SessionContext) {
		const { repo } = requireGodot(ctx);
		const command = str(args, "command");
		if (!command.trim()) return err("an empty command");
		const probe = probeSandbox(ctx.config.sandbox.bwrapPath);
		if (!probe.ok) return err(`Command refused: the sandbox is unavailable (${probe.reason}); shell commands are blocked rather than run unsandboxed.`);
		const timeout = num(args, "timeoutSeconds") ?? ctx.config.sandbox.timeoutSeconds;
		try {
			const r = await runSandboxed(sandboxOptions(ctx), command, repo.toplevel, timeout);
			return json({ exitCode: r.exitCode, output: r.output });
		} catch (error) {
			if (error instanceof CommandRefused) return err(error.message);
			return err(`bash failed: ${(error as Error).message}`);
		}
	},
};
