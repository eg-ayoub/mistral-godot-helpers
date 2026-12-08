// Tier-2 routing, Vibe port (pi-free): a local decision model (default Kev-4B via llama-server) answers one
// yes/no question per candidate skill over llama.cpp's OpenAI-compatible HTTP API — the pi extension went
// through pi's classify() API; here the MCP server talks to llama-server directly. The server process is
// started on demand and stopped when routing ends (or after keepAliveSeconds).
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import type { ClassifierConfig } from "../config.ts";
import type { FileDiff, RouteDecision } from "../review/types.ts";
import type { SkillCatalog, SkillInfo } from "./catalog.ts";
import { routingInput } from "./router.ts";
import { systemOneClassify, type Answer, type BoolQuestion, type Question } from "./system-one.ts";

/** Skills about the agent's own workflow rather than about Godot code; never routed. */
export const META_SKILLS = new Set(["using-godot-prompter", "godot-mentor", "godot-project-setup"]);

function findOnPath(name: string): string | undefined {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (dir && existsSync(join(dir, name))) return join(dir, name);
	}
	return undefined;
}

const helpCache = new Map<string, Promise<string>>();

/** `llama-server --help`, to pick flags this build knows (they changed between releases). */
function serverHelp(bin: string): Promise<string> {
	let help = helpCache.get(bin);
	if (!help) {
		help = new Promise((resolve) => execFile(bin, ["--help"], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (_e, stdout, stderr) => resolve(`${stdout}${stderr}`)));
		helpCache.set(bin, help);
	}
	return help;
}

/**
 * Read the weights instead of mapping them. Measured with llama.cpp b11815 (Vulkan) on an RTX 4050 laptop GPU:
 * Kev-4B Q4_K_M took 91 s to start with mmap and 2-4 s without.
 */
export function noMmapArgs(help: string): string[] {
	if (help.includes("--load-mode")) return ["-lm", "none"];
	if (help.includes("--no-mmap")) return ["--no-mmap"];
	return [];
}

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.once("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const port = (s.address() as { port: number }).port;
			s.close(() => resolve(port));
		});
	});
}

async function waitHealthy(url: string, child: ChildProcess, timeoutMs: number, spawnError: () => string | undefined, signal?: AbortSignal): Promise<string | undefined> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (signal?.aborted) return "aborted";
		const failed = spawnError();
		if (failed) return `llama-server could not start: ${failed}`;
		if (child.exitCode !== null || child.signalCode !== null) return `llama-server exited (${child.exitCode ?? child.signalCode})`;
		try {
			const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
			if (res.ok) return undefined;
		} catch {
			// not up yet
		}
		await new Promise((r) => setTimeout(r, 300));
	}
	return `llama-server did not become ready within ${Math.round(timeoutMs / 1000)}s`;
}

export interface HostStatus {
	running: boolean;
	baseUrl?: string;
	gpuLayers?: number;
	modelReady: boolean;
	lastError?: string;
	log: string;
}

function withTimeout(signal: AbortSignal | undefined, seconds: number | undefined): AbortSignal | undefined {
	if (!seconds) return signal;
	const timeout = AbortSignal.timeout(seconds * 1000);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export interface YesNoResult {
	p: number;
	error?: string;
}

/** One llama-server process for the decision model, started on demand and stopped after use. */
export class ClassifierHost {
	private child?: ChildProcess;
	private baseUrl?: string;
	private gpuLayers?: number;
	private idleTimer?: NodeJS.Timeout;
	private log = "";
	lastError?: string;
	private readonly modelsDir: string;
	private readonly configOf: () => ClassifierConfig;

	/** `config` is read on every use, so a reloaded config applies to the next start. */
	constructor(modelsDir: string, config: () => ClassifierConfig) {
		this.modelsDir = modelsDir;
		this.configOf = config;
	}

	private get config(): ClassifierConfig {
		return this.configOf();
	}

	binary(): string | undefined {
		return this.config.llamaServer ?? findOnPath("llama-server");
	}

	private readyMarker(): string {
		const key = createHash("sha1").update(this.config.hfRepo).digest("hex").slice(0, 12);
		return join(this.modelsDir, `.ready-${key}`);
	}

	/** True when starting needs no download: a model path, or the Hugging Face model fetched before. */
	modelReady(): boolean {
		return this.config.modelPath ? existsSync(this.config.modelPath) : existsSync(this.readyMarker());
	}

	status(): HostStatus {
		return { running: !!this.child, baseUrl: this.baseUrl, gpuLayers: this.gpuLayers, modelReady: this.modelReady(), lastError: this.lastError, log: this.log.slice(-2000) };
	}

	private modelArgs(): { args: string[]; downloading: boolean } {
		if (this.config.modelPath) return { args: ["-m", this.config.modelPath], downloading: false };
		// let llama-server fetch and cache the GGUF (first use needs network and a few minutes)
		return { args: ["-hf", this.config.hfRepo], downloading: true };
	}

	private async launch(gpuLayers: number, signal?: AbortSignal): Promise<string | undefined> {
		const bin = this.binary();
		if (!bin) return "llama-server was not found (install llama.cpp >= 0.6.0, or set classifier.llamaServer)";
		if (!existsSync(bin)) return `llama-server was not found at ${bin}`;
		if (this.config.modelPath && !existsSync(this.config.modelPath)) return `the classifier model ${this.config.modelPath} does not exist`;
		const port = await freePort();
		const model = this.modelArgs();
		const help = await serverHelp(bin);
		const args = [
			...model.args,
			"--host",
			"127.0.0.1",
			"--port",
			String(port),
			"-np",
			"1",
			"-c",
			String(this.config.contextSize),
			"-b",
			String(this.config.ubatch),
			"-ub",
			String(this.config.ubatch),
			"-ngl",
			String(gpuLayers),
			...noMmapArgs(help),
			...this.config.extraArgs,
		];
		this.log = "";
		let spawnError: string | undefined;
		mkdirSync(this.modelsDir, { recursive: true });
		const child = spawn(bin, args, {
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, LLAMA_CACHE: process.env.LLAMA_CACHE ?? this.modelsDir },
		});
		child.stdout?.on("data", (d: Buffer) => (this.log = (this.log + d.toString("utf8")).slice(-20000)));
		child.stderr?.on("data", (d: Buffer) => (this.log = (this.log + d.toString("utf8")).slice(-20000)));
		child.on("error", (e) => {
			spawnError = e.message;
			this.log += `\n${e.message}`;
		});
		this.child = child;
		const url = `http://127.0.0.1:${port}`;
		const timeout = (model.downloading ? Math.max(this.config.startupTimeoutSeconds, 1800) : this.config.startupTimeoutSeconds) * 1000;
		const problem = await waitHealthy(url, child, timeout, () => spawnError, signal);
		if (problem) {
			this.kill();
			return problem;
		}
		this.baseUrl = url;
		this.gpuLayers = gpuLayers;
		if (model.downloading) writeFileSync(this.readyMarker(), `${this.config.hfRepo}\n`);
		return undefined;
	}

	/** Start the server if needed; returns an error message on failure. */
	async ensure(signal?: AbortSignal): Promise<string | undefined> {
		this.touch();
		if (this.child && this.baseUrl) return undefined;
		const g = this.config.gpuLayers;
		let problem = await this.launch(g === "auto" ? 999 : g, signal);
		if (problem && g === "auto" && !signal?.aborted && problem !== "aborted") {
			// not enough VRAM next to whatever else holds the GPU: run on the CPU
			problem = await this.launch(0, signal);
		}
		if (problem) {
			this.lastError = `${problem}${this.log ? `\n${this.log.split("\n").slice(-8).join("\n")}` : ""}`;
			return this.lastError;
		}
		this.lastError = undefined;
		return undefined;
	}

	private touch(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		if (this.config.keepAliveSeconds <= 0) return;
		this.idleTimer = setTimeout(() => void this.stop(), this.config.keepAliveSeconds * 1000);
		this.idleTimer.unref();
	}

	/** Called after a use: stop now, or leave the idle timer to do it. */
	async release(): Promise<void> {
		if (this.config.keepAliveSeconds <= 0) await this.stop();
		else this.touch();
	}

	private kill(): void {
		const child = this.child;
		this.child = undefined;
		this.baseUrl = undefined;
		if (child?.pid) {
			try {
				process.kill(-child.pid, "SIGTERM");
			} catch {
				child.kill("SIGTERM");
			}
			const pid = child.pid;
			setTimeout(() => {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					// gone
				}
			}, 3000).unref();
		}
	}

	async stop(): Promise<void> {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		if (!this.child) return;
		this.kill();
	}

	/**
	 * One yes/no question to the decision model. Returns P(yes) from the first token's logprobs when the
	 * server provides them, else from the generated word (0.9/0.1).
	 */
	async classify(state: Record<string, unknown>, questions: Record<string, Question>, signal?: AbortSignal): Promise<{ answers?: Record<string, Answer>; error?: string }> {
		if (!this.child || !this.baseUrl) return { error: "the classifier is not running" };
		const r = await systemOneClassify(`${this.baseUrl}/v1`, "local-decision-model", state, questions, {
			signal: withTimeout(signal, this.config.requestTimeoutSeconds),
		});
		if (r.stopReason !== "stop") return { error: r.errorMessage };
		return { answers: r.answers };
	}

	/** One yes/no question via the System One endpoint; returns P(true). */
	async askYesNo(question: BoolQuestion, state: Record<string, unknown> = {}, signal?: AbortSignal): Promise<YesNoResult> {
		const r = await this.classify(state, { q: question }, signal);
		if (r.error) return { p: 0, error: r.error };
		const a = r.answers?.q;
		if (!a || a.type !== "bool") return { p: 0, error: "no bool answer" };
		return { p: a.probability };
	}

}

/** Question id for a skill (kept for parity with the pi extension's logs). */
export function questionId(skill: string): string {
	return `s_${skill.replace(/[^A-Za-z0-9]+/g, "_")}`;
}

export function questionFor(skill: SkillInfo): BoolQuestion {
	const scope = skill.description.replace(/^Use when\s+/i, "");
	return {
		type: "bool",
		instructions: `Does reviewing this change need the "${skill.title ?? skill.name}" guidance (${skill.name})? It applies when ${scope}`,
		criteria: {
			true: `The changed code involves this: ${scope}`,
			false: `The changed code does not involve ${skill.name}`,
		},
	};
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text;
}

export interface ClassifyRouteOptions {
	threshold: number;
	alwaysOn: string[];
	maxCandidates?: number;
	/** "all": ask about every code skill, not only the rules' candidates. */
	scope?: "rules" | "all";
	temperature?: number;
	requestTimeoutSeconds?: number;
}

/**
 * The selection rule: always-on skills stay; a candidate is kept when p >= threshold, a strong rule hit
 * (score >= 3) always, a score-2 rule hit when p >= threshold × weakRuleFactor. Unchosen skills with some
 * probability stay advertised as candidates.
 */
export function applyProbabilities(decision: RouteDecision, asked: string[], probs: Record<string, number>, threshold: number, weakRuleFactor = 1): RouteDecision {
	const ruleSkills = decision.selected.filter((s) => s.source === "rule");
	const selected: RouteDecision["selected"] = decision.selected.filter((s) => s.source === "always");
	for (const name of asked) {
		const p = probs[name] ?? 0;
		const rule = ruleSkills.find((r) => r.skill === name);
		const keep = (rule && rule.score >= 3) || p >= threshold || (rule && rule.score >= 2 && p >= threshold * weakRuleFactor);
		if (keep) selected.push({ skill: name, score: Math.round(p * 10 * 100) / 100 + (rule?.score ?? 0), source: rule && p < threshold ? "rule" : "classifier" });
	}
	const chosen = new Set(selected.map((s) => s.skill));
	return { ...decision, selected, candidates: asked.filter((s) => !chosen.has(s) && (probs[s] ?? 0) >= threshold / 3) };
}

/**
 * Refine rule decisions with the classifier: candidates and weak rule hits are kept when p >= threshold,
 * strong rule hits (score >= 3) and always-on skills stay; score-2 hits need p >= threshold × factor.
 */
export async function refineWithClassifier(
	host: ClassifierHost,
	files: FileDiff[],
	decisions: RouteDecision[],
	catalog: SkillCatalog,
	opts: ClassifyRouteOptions,
	signal?: AbortSignal,
	progress?: (msg: string) => void,
): Promise<RouteDecision[]> {
	const out: RouteDecision[] = [];
	let n = 0;
	for (const decision of decisions) {
		n++;
		const file = files.find((f) => f.path === decision.file);
		if (!file || signal?.aborted) {
			out.push(decision);
			continue;
		}
		progress?.(`Classifying ${file.path} (${n}/${decisions.length})…`);
		const ruleSkills = decision.selected.filter((s) => s.source === "rule");
		const pool = opts.scope === "all" ? catalog.all().map((s) => s.name) : decision.candidates;
		const candidates = [...new Set([...ruleSkills.map((s) => s.skill), ...pool])]
			.filter((s) => !opts.alwaysOn.includes(s) && !META_SKILLS.has(s))
			.map((s) => catalog.get(s))
			.filter((s): s is SkillInfo => !!s)
			.slice(0, opts.maxCandidates ?? (opts.scope === "all" ? 128 : 16));
		if (candidates.length === 0) {
			out.push(decision);
			continue;
		}
		const input = routingInput(file);
		// one systemone call per file with all candidate questions (batched, like the pi extension)
		const r = await host.classify(
			{ file: file.path, language: file.lang, declaration: clip(input.header, 500), change: clip(input.changed, 3000), surrounding_code: clip(input.context, 1500) },
			Object.fromEntries(candidates.map((s) => [questionId(s.name), questionFor(s)])),
			signal,
		);
		if (r.error || signal?.aborted) {
			out.push({ ...decision, classifier: { model: "local-llama-server", ok: false, error: r.error ?? "aborted" } });
			continue;
		}
		const probs: Record<string, number> = {};
		for (const s of candidates) {
			const a = r.answers?.[questionId(s.name)];
			if (a?.type === "bool") probs[s.name] = a.probability;
		}
		out.push({ ...applyProbabilities(decision, candidates.map((s) => s.name), probs, opts.threshold), classifier: { model: "local-llama-server", ok: true, probabilities: probs } });
	}
	return out;
}

/** One short line per skill, for shortlists. */
export function shortDescription(skill: SkillInfo): string {
	return skill.description.replace(/^Use when\s+/i, "").split(/[.;—–(]/)[0].trim().slice(0, 70);
}

/**
 * Skills most relevant to a free-text question (advisor pre-routing), best first. One `choice` question
 * over all skills makes a shortlist, then one batched bool question per shortlisted skill decides.
 * Without a running classifier (or when the choice question is refused), every skill gets a bool
 * question. Without any answer, returns [] and the caller falls back to its own judgment.
 */
export async function rankSkillsForText(
	host: ClassifierHost,
	text: string,
	skills: SkillInfo[],
	opts: { threshold: number; topK: number; shortlist?: number },
	signal?: AbortSignal,
): Promise<{ skill: string; p: number }[]> {
	if (skills.length === 0) return [];
	const state = { question: clip(text, 4000) };
	let pool = skills.filter((s) => !META_SKILLS.has(s.name));
	const shortlist = opts.shortlist ?? 8;
	if (pool.length > shortlist) {
		const r = await host.classify(
			state,
			{
				topic: {
					type: "choice",
					instructions: "Which Godot guidance is most relevant to answering this question about a Godot 4 project?",
					criteria: Object.fromEntries(pool.map((s) => [s.name, shortDescription(s)])),
				},
			},
			signal,
		);
		const answer = r.error ? undefined : r.answers?.topic;
		if (answer?.type === "choice") {
			const ranked = Object.entries(answer.probabilities).sort((a, b) => b[1] - a[1]);
			const names = new Set(ranked.slice(0, shortlist).map(([k]) => k));
			pool = pool.filter((s) => names.has(s.name));
		} else if (signal?.aborted) {
			return [];
		}
	}
	const r = await host.classify(
		state,
		Object.fromEntries(pool.map((s) => [questionId(s.name), { ...questionFor(s), instructions: `Does answering this question about a Godot project need the "${s.title ?? s.name}" guidance (${s.name})? It applies when ${s.description.replace(/^Use when\s+/i, "")}` }])),
		signal,
	);
	if (r.error) return [];
	return pool
		.map((s) => {
			const a = r.answers?.[questionId(s.name)];
			return { skill: s.name, p: a?.type === "bool" ? a.probability : 0 };
		})
		.filter((x) => x.p >= opts.threshold)
		.sort((a, b) => b.p - a.p)
		.slice(0, opts.topK);
}
