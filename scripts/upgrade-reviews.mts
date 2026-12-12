// Backfill record.summary and re-render review.md for reviews finalized before the summary
// field existed, so they render in the new format. Idempotent: reviews that already have a
// summary are skipped. Usage:
//   node --experimental-strip-types scripts/upgrade-reviews.mts <reviewsDir> [<reviewsDir> ...]
// e.g. the plugin data dir of one repo:
//   node --experimental-strip-types scripts/upgrade-reviews.mts "$PLUGIN_DATA"/*/reviews
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderMarkdown } from "../server/core/review/report-md.ts";
import { buildSummary } from "../server/core/review/summary.ts";
import type { ReviewRecord } from "../server/core/review/record.ts";

let upgraded = 0;
let skipped = 0;
for (const dir of process.argv.slice(2)) {
	if (!existsSync(dir)) continue;
	for (const id of readdirSync(dir)) {
		const file = join(dir, id, "review.json");
		if (!existsSync(file)) continue;
		try {
			const r = JSON.parse(readFileSync(file, "utf8")) as ReviewRecord;
			if (r.summary) {
				skipped++;
				continue;
			}
			r.summary = buildSummary(r);
			writeFileSync(file, JSON.stringify(r, null, 1));
			writeFileSync(join(dir, id, "review.md"), renderMarkdown(r));
			upgraded++;
			console.log("upgraded", join(dir, id));
		} catch {
			// a review being written
		}
	}
}
console.log(`done: ${upgraded} upgraded, ${skipped} already had a summary`);
