import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSummary } from "../../server/core/review/summary.ts";
import type { ReviewRecord } from "../../server/core/review/record.ts";

function record(comments: Partial<ReviewRecord["comments"][number]>[]): ReviewRecord {
	return {
		version: 1,
		id: "r",
		createdAt: "2026-01-01T00:00:00.000Z",
		durationMs: 1000,
		repo: { toplevel: "/repo", id: "repo" },
		target: { label: "unstaged", description: "unstaged changes against develop", resolved: {} as never },
		files: [
			{ path: "a.gd", status: "M", added: 10, removed: 2, hunks: [] } as never,
			{ path: "b.gd", status: "A", added: 5, removed: 0, hunks: [] } as never,
		],
		comments: comments.map((c, i) => ({ id: `c${i}`, file: "a.gd", line: 1, severity: "minor", title: "t", body: "", ...c }) as never),
		checks: [{ name: "lint", status: "passed", findings: [] } as never],
		routing: { decisions: [], units: [] },
		workers: [],
		warnings: [],
		status: "complete",
	};
}

describe("buildSummary", () => {
	it("writes a 3-4 sentence changeset summary", () => {
		const s = buildSummary(record([{ severity: "minor" }]));
		const sentences = s.changeset.split(/(?<=[.!]) /);
		assert.ok(sentences.length >= 3 && sentences.length <= 4, `expected 3-4 sentences, got ${sentences.length}`);
		assert.match(s.changeset, /unstaged changes against develop/);
		assert.match(s.changeset, /2 file\(s\) changed, \+15\/-2/);
		assert.match(s.changeset, /Checks: 1 passed, 0 failed/);
		assert.match(s.changeset, /1 finding\(s\): 0 critical, 0 important, 1 minor, 0 nit/);
	});

	it("lists only critical/important findings, critical first, as key findings", () => {
		const s = buildSummary(
			record([
				{ severity: "minor", title: "m" },
				{ severity: "important", title: "i" },
				{ severity: "critical", title: "c" },
			]),
		);
		assert.deepEqual(s.keyFindings.map((k) => k.title), ["c", "i"]);
	});

	it("omits key findings when there are none above minor", () => {
		const s = buildSummary(record([{ severity: "minor" }, { severity: "nit" }]));
		assert.equal(s.keyFindings.length, 0);
	});
});
