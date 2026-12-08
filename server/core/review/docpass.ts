// The doc pass, pi-free parts: the role text and the message that drives it. In the pi extension the
// pass ran as one turn of the main session in review-docs mode; in the Vibe plugin the review skill
// runs it after the workers (the gate's docpass.json marker allows DESIGN.md/AGENTS.md edits then).
import type { FileDiff, ReviewComment } from "./types.ts";

export const DOCPASS_ROLE = `You maintain this project's DESIGN.md and AGENTS.md. A review of a change just finished. Your only job now is to keep those two documents consistent with the code after the change.
- Read the parts of the code you need to confirm what changed.
- Make consistency edits only: describe the architecture as the code now implements it. Do not redesign, do not add opinions or TODOs, do not restate review findings.
- If the change introduces or changes an architectural rule, state it in AGENTS.md as a general invariant: the principle, why it exists, how to spot a violation, and the known instances. Do not narrow an invariant to one example.
- Use edit with small exact replacements. Never rewrite a document.
- If the documents are already accurate, change nothing.
- End with one or two sentences: which sections you changed and why, or that the documents are up to date.`;

export interface DocPassInput {
	targetLabel: string;
	files: FileDiff[];
	comments: ReviewComment[];
}

export function docPassMessage(input: DocPassInput, docs: string[]): string {
	const files = input.files
		.filter((f) => !f.skipped)
		.map((f) => `- ${f.path} (${f.status}, +${f.added} -${f.removed})${f.summary ? `: ${f.summary.split("\n").slice(0, 3).join("; ")}` : ""}`);
	const relevant = input.comments
		.filter((c) => c.discipline === "project" || /DESIGN|AGENTS|architect|invariant|drift/i.test(`${c.title} ${c.body}`))
		.slice(0, 25)
		.map((c) => `- [${c.severity}] ${c.file}${c.line ? `:${c.line}` : ""} ${c.title}`);
	return [
		`Review of ${input.targetLabel} is complete. Now check that ${docs.join(" and ")} still describe the code.`,
		"",
		"Changed files:",
		...files,
		"",
		relevant.length ? "Findings about architecture or the docs:" : "No findings were about architecture or the docs.",
		...relevant,
		"",
		`Update ${docs.join(" and ")} only where they no longer match the code. If nothing needs to change, say so.`,
	].join("\n");
}
