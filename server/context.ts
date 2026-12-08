// Per-call context for the MCP tools: the repository at the session's cwd, the config, the memory store.
// This is the Vibe-side replacement for the pi extension's Runtime: PLUGIN_DATA plays the role of pi's
// agent dir, and every tool receives the session cwd explicitly (Vibe does not inject it into MCP env).
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, dataDir, loadConfig, repoDataDir, type Config } from "./core/config.ts";
import { MemoryStore } from "./core/memory/store.ts";
import { detectRepo, isGodotRepo, type RepoInfo } from "./core/repo.ts";
import type { SandboxOptions } from "./core/security/sandbox.ts";
import { ClassifierHost } from "./core/skills/classifier.ts";
import { SkillSource } from "./core/skills/source.ts";

export const PLUGIN_ROOT = process.env.PLUGIN_ROOT ?? join(homedir(), ".vibe", "plugins", "godot-helpers");

/** Where all plugin state lives. PLUGIN_DATA under Vibe; GODOT_HELPERS_DATA or a home fallback in tests. */
export function dataRoot(): string {
	return process.env.PLUGIN_DATA ?? process.env.GODOT_HELPERS_DATA ?? join(homedir(), ".vibe", "godot-helpers-data");
}

/** config.ts appends "godot-helpers" to the agent dir; passing the data root keeps everything under it. */
export function agentDir(): string {
	return dataRoot();
}

export interface SessionContext {
	cwd: string;
	repo?: RepoInfo;
	/** True when the cwd is inside a Godot repository: the guarded behavior applies. */
	active: boolean;
	config: Config;
	configError?: string;
	memory?: MemoryStore;
	reviewsDir?: string;
}

export async function resolveContext(cwd: string): Promise<SessionContext> {
	const repo = await detectRepo(cwd);
	const active = isGodotRepo(repo);
	let config = DEFAULT_CONFIG;
	let configError: string | undefined;
	try {
		config = loadConfig(agentDir(), repo?.id);
	} catch (error) {
		configError = (error as Error).message;
	}
	const memory = active && repo ? new MemoryStore(repoDataDir(agentDir(), repo.id), repo.toplevel) : undefined;
	return {
		cwd,
		repo,
		active,
		config,
		configError,
		memory,
		reviewsDir: repo ? join(repoDataDir(agentDir(), repo.id), "reviews") : undefined,
	};
}

/** Throw a tool-friendly error unless the cwd is inside a Godot repository. */
export function requireGodot(ctx: SessionContext): { repo: RepoInfo; memory: MemoryStore } {
	if (!ctx.active || !ctx.repo || !ctx.memory) {
		throw new Error(
			ctx.repo
				? "not a Godot repository (no project.godot in the git work tree): godot-helpers is inactive here"
				: "not inside a git work tree: godot-helpers is inactive here",
		);
	}
	return { repo: ctx.repo, memory: ctx.memory };
}

export function skillsStore(): string {
	return join(dataDir(agentDir()), "skills");
}

export function skillSource(): SkillSource {
	return new SkillSource(join(skillsStore(), "GodotPrompter"));
}

let host: ClassifierHost | undefined;

/** One classifier (llama-server) per MCP server process, started on demand. */
export function classifierHost(getConfig: () => Config): ClassifierHost {
	if (!host) host = new ClassifierHost(join(dataDir(agentDir()), "models"), getConfig);
	return host;
}

/** The skills folder in use: skills.path, else the downloaded GodotPrompter copy. */
export function skillsRoot(ctx: SessionContext): string | undefined {
	return ctx.config.skills.path ?? skillSource().current()?.skillsDir;
}

/** Every folder skills are loaded from, existing ones only. */
export function skillRoots(ctx: SessionContext): string[] {
	const root = skillsRoot(ctx);
	return [...(root ? [root] : []), ...ctx.config.skills.extraPaths].filter((r) => existsSync(r));
}

export function readRoots(ctx: SessionContext): string[] {
	const roots = [ctx.config.skills.path ?? skillsStore(), ...ctx.config.skills.extraPaths, ...ctx.config.readRoots];
	return roots.filter((r) => existsSync(r)).map((r) => realpathSync(r));
}

export function sandboxOptions(ctx: SessionContext): SandboxOptions {
	const { repo } = requireGodot(ctx);
	return {
		repoRoot: repo.toplevel,
		extraOverlays: repo.externalGitDir ? [repo.externalGitDir] : [],
		extraReadOnly: [...ctx.config.sandbox.extraReadOnly, ...readRoots(ctx)],
		env: ctx.config.sandbox.env,
		bwrapPath: ctx.config.sandbox.bwrapPath,
		allowlist: { makeTargets: ctx.config.sandbox.makeTargets, extraCommands: ctx.config.sandbox.extraCommands },
	};
}
