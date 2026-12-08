// Small sentinels/helpers replacing the vitest matchers the ported tests used.
import assert from "node:assert/strict";

export function arrayContaining(items: unknown[]): { __arrayContaining: unknown[] } {
	return { __arrayContaining: items };
}

export function any(cls: unknown): { __any: unknown } {
	return { __any: cls };
}

export function stringMatching(re: RegExp): { __re: RegExp } {
	return { __re: re };
}

/** Recursive partial deep-equal with sentinels (arrayContaining, any, stringMatching). */
export function matchObject(actual: unknown, expected: unknown, path = "root"): void {
	if (expected && typeof expected === "object") {
		const e = expected as Record<string, unknown>;
		if ("__arrayContaining" in e) {
			assert.ok(Array.isArray(actual), `${path}: expected an array`);
			for (const item of e.__arrayContaining as unknown[]) assert.ok((actual as unknown[]).includes(item), `${path}: missing ${JSON.stringify(item)}`);
			return;
		}
		if ("__any" in e) {
			const cls = e.__any as { name: string };
			assert.strictEqual(typeof actual, cls.name.toLowerCase() === "string" ? "string" : cls.name.toLowerCase(), `${path}: expected ${cls.name}`);
			return;
		}
		if ("__re" in e) {
			assert.match(String(actual), e.__re as RegExp, `${path}: string mismatch`);
			return;
		}
		assert.ok(actual && typeof actual === "object", `${path}: expected an object`);
		for (const [k, v] of Object.entries(e)) matchObject((actual as Record<string, unknown>)[k], v, `${path}.${k}`);
		return;
	}
	assert.deepStrictEqual(actual, expected, path);
}
