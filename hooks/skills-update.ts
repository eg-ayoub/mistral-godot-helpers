#!/usr/bin/env node
// session_start hook: in a Godot repository, check for a newer GodotPrompter release in the
// background, like the pi extension did on every start. The hook itself detaches immediately
// (the child does the git work), so the session never waits for the check.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir, loadConfig } from "../server/core/config.ts";
import { detectRepo, isGodotRepo } from "../server/core/repo.ts";
import { SkillSource } from "../server/core/skills/source.ts";

function agentDir(): string {
	return process.env.PLUGIN_DATA ?? process.env.GODOT_HELPERS_DATA ?? join(homedir(), ".vibe", "godot-helpers-data");
}

function readStdin(): Promise<string> {
	return new Promise((resolve) => {
		let s = "";
		process.stdin.on("data", (d) => (s += d));
		process.stdin.on("end", () => resolve(s));
	});
}

async function main(): Promise<void> {
	if (process.env.GH_SKILLS_UPDATE_CHILD === "1") {
		// the detached child: do the actual update
		const payload = JSON.parse(await readStdin());
		const cwd: string = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
		const repo = await detectRepo(cwd);
		if (!repo || !isGodotRepo(repo)) process.exit(0);
		const config = loadConfig(agentDir(), repo.id);
		if (config.skills.path || !config.skills.source.autoUpdate) process.exit(0);
		const logFile = join(dataDir(agentDir()), "skills-update.log");
		try {
			const result = await new SkillSource(join(dataDir(agentDir()), "skills", "GodotPrompter")).update(config.skills.source);
			mkdirSync(dataDir(agentDir()), { recursive: true });
			appendFileSync(logFile, `${new Date().toISOString()} ${repo.id}: ${result.status}${result.status === "failed" ? ` (${result.error})` : ""}\n`);
		} catch (error) {
			try {
				appendFileSync(logFile, `${new Date().toISOString()} ${repo.id}: error ${(error as Error).message}\n`);
			} catch {
				// nowhere to log
			}
		}
		process.exit(0);
	}
	// the hook process: detach the worker, forward the payload, exit immediately
	const payload = await readStdin();
	const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(import.meta.url)], {
		detached: true,
		stdio: ["pipe", "ignore", "ignore"],
		env: { ...process.env, GH_SKILLS_UPDATE_CHILD: "1" },
	});
	child.unref();
	child.stdin?.write(payload);
	child.stdin?.end();
	process.exit(0);
}

main().catch(() => process.exit(0));
