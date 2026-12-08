// A client for llama.cpp's System One endpoint (POST <baseUrl>/systemone). Kev-4B and similar decision
// models serve no text generation — /v1/chat/completions answers 501 — so classification must go here.
// Wire format: public `bool` questions travel as `noul`; answers come back as { type: "noul", noul: p }.
// (Ported from pi-godot-helpers' system-one.ts, with the pi provider types replaced by local ones.)
export interface BoolQuestion {
	type: "bool";
	instructions: string;
	criteria: { true: string; false: string };
}

export interface ChoiceQuestion {
	type: "choice";
	instructions: string;
	criteria: Record<string, string>;
}

export type Question = BoolQuestion | ChoiceQuestion;

export type Answer =
	| { type: "bool"; probability: number }
	| { type: "score"; score: number; confidence: number }
	| { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number };

export interface ClassifyResult {
	answers: Record<string, Answer>;
	stopReason: "stop" | "error" | "aborted";
	errorMessage?: string;
	usage?: { input: number; output: number };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function num(v: unknown, what: string): number {
	if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`System One returned no ${what}`);
	return v;
}

function parseAnswer(id: string, type: string, a: unknown): Answer {
	if (!isRecord(a)) throw new Error(`System One did not answer ${id}`);
	if (type === "bool") {
		if (a.type !== "noul") throw new Error(`System One did not return a bool answer for ${id}`);
		return { type: "bool", probability: num(a.noul, `probability for ${id}`) };
	}
	if (type === "score") {
		if (a.type !== "score") throw new Error(`System One did not return a score answer for ${id}`);
		return { type: "score", score: num(a.score, `score for ${id}`), confidence: num(a.confidence, `confidence for ${id}`) };
	}
	if (a.type !== "choice" || typeof a.choice !== "string" || !isRecord(a.probabilities)) throw new Error(`System One did not return a choice answer for ${id}`);
	const probabilities = Object.fromEntries(Object.entries(a.probabilities).map(([k, p]) => [k, num(p, `probability for ${id}.${k}`)]));
	return { type: "choice", choice: a.choice, probabilities, confidence: num(a.confidence, `confidence for ${id}`) };
}

/** POST one batch of questions to <baseUrl>/systemone (baseUrl includes the /v1 prefix). */
export async function systemOneClassify(
	baseUrl: string,
	model: string,
	state: Record<string, unknown>,
	questions: Record<string, Question>,
	opts: { apiKey?: string; signal?: AbortSignal; fetchFn?: typeof fetch } = {},
): Promise<ClassifyResult> {
	const result: ClassifyResult = { answers: {}, stopReason: "stop" };
	try {
		const wire = Object.fromEntries(Object.entries(questions).map(([id, q]) => [id, q.type === "bool" ? { ...q, type: "noul" } : q]));
		const res = await (opts.fetchFn ?? fetch)(new URL("systemone", `${baseUrl.replace(/\/+$/, "")}/`), {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey ?? "local"}` },
			body: JSON.stringify({ model, state, questions: wire }),
			signal: opts.signal,
		});
		const text = await res.text();
		if (!res.ok) throw new Error(`System One answered ${res.status}: ${text.slice(0, 500)}`);
		const body = JSON.parse(text) as unknown;
		if (!isRecord(body) || !isRecord(body.answers)) throw new Error("System One returned an unexpected response");
		result.answers = Object.fromEntries(Object.entries(questions).map(([id, q]) => [id, parseAnswer(id, q.type, body.answers[id])]));
		if (isRecord(body.usage)) {
			result.usage = {
				input: typeof body.usage.input_tokens === "number" ? body.usage.input_tokens : 0,
				output: typeof body.usage.output_tokens === "number" ? body.usage.output_tokens : 0,
			};
		}
	} catch (e) {
		result.stopReason = opts.signal?.aborted ? "aborted" : "error";
		result.errorMessage = (e as Error).message;
	}
	return result;
}
