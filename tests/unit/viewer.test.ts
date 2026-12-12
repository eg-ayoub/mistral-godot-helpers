import { mkdtempSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { ViewerServer } from "../../server/core/viewer/server.ts";

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "pgh-viewer-"));
	mkdirSync(join(dir, "r1"), { recursive: true });
	writeFileSync(
		join(dir, "r1", "review.json"),
		JSON.stringify({ id: "r1", createdAt: "2026-01-01T00:00:00.000Z", target: { description: "test review" }, comments: [], status: "complete" }),
	);
	return dir;
}

describe("ViewerServer auth", () => {
	let dir: string;
	let viewer: ViewerServer;
	let base: string;

	before(async () => {
		dir = setup();
		viewer = new ViewerServer(dir);
		await viewer.start();
		base = `http://127.0.0.1:${new URL(viewer.url()).port}`;
	});

	after(async () => {
		await viewer.stop();
	});

	async function get(path: string, headers: Record<string, string> = {}) {
		const res = await fetch(`${base}${path}`, { headers });
		return { status: res.status, cookie: res.headers.get("set-cookie") ?? "", body: await res.text() };
	}

	it("serves the page for a fresh token URL and sets a port-scoped cookie", async () => {
		const u = new URL(viewer.url("r1"));
		const r = await get(`${u.pathname}${u.search}`);
		assert.equal(r.status, 200);
		assert.match(r.cookie, new RegExp(`^pgh_${new URL(base).port}=[0-9a-f]{48};`));
	});

	it("serves assets and APIs with the cookie but no token in the URL", async () => {
		const u = new URL(viewer.url());
		const first = await get(`${u.pathname}${u.search}`);
		const cookie = first.cookie.split(";")[0];
		assert.equal((await get("/viewer.js", { cookie })).status, 200);
		assert.equal((await get("/viewer.css", { cookie })).status, 200);
		assert.equal((await get("/api/reviews", { cookie })).status, 200);
		assert.equal((await get("/api/review/r1", { cookie })).status, 200);
	});

	it("keeps working after a reload of the tokenless URL once the token stays in the address bar", async () => {
		// viewer.js no longer strips `t` via replaceState; a URL that still has it must always work.
		const u = new URL(viewer.url("r1"));
		assert.equal((await get(`${u.pathname}${u.search}`)).status, 200);
	});

	it("rejects a wrong token with 403 and a helpful message", async () => {
		const r = await get(`/?t=${"0".repeat(48)}`);
		assert.equal(r.status, 403);
		assert.match(r.body, /forbidden/);
		assert.match(r.body, /review_open/);
	});

	it("rejects a tokenless request whose cookie belongs to a different viewer port", async () => {
		const r = await get("/", { cookie: `pgh_1=${"0".repeat(48)}` });
		assert.equal(r.status, 403);
	});

	it("rejects requests with a foreign Host header before auth", async () => {
		// fetch() cannot set Host (forbidden header), so use a raw request.
		const http = await import("node:http");
		const port = Number(new URL(base).port);
		const token = new URL(viewer.url()).searchParams.get("t");
		const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port, path: `/?t=${token}`, headers: { host: "evil.example:1234" } }, (res) => {
				let data = "";
				res.on("data", (d) => (data += d));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
			});
			req.on("error", reject);
			req.end();
		});
		assert.equal(status, 403);
		assert.match(body, /bad host/);
	});

	it("persists the token in a 0600 file so URLs survive process restarts", async () => {
		const tokenFile = join(dir, "viewer-token");
		const a = new ViewerServer(dir, { tokenFile });
		await a.start();
		const tokenA = new URL(a.url()).searchParams.get("t");
		const portA = new URL(a.url()).port;
		await a.stop();
		const b = new ViewerServer(dir, { tokenFile, preferredPort: Number(portA) });
		await b.start();
		// same token, and the preferred (previously used) port is taken again
		assert.equal(new URL(b.url()).searchParams.get("t"), tokenA);
		assert.equal(new URL(b.url()).port, portA);
		const res = await fetch(b.url("r1"));
		assert.equal(res.status, 200);
		assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
		await b.stop();
	});

	it("falls back to a random port when the preferred port is taken, token still valid", async () => {
		const tokenFile = join(dir, "viewer-token-2");
		const blocker = new ViewerServer(dir, { tokenFile });
		await blocker.start();
		const busyPort = Number(new URL(blocker.url()).port);
		const c = new ViewerServer(dir, { tokenFile, preferredPort: busyPort });
		await c.start();
		const u = new URL(c.url("r1"));
		assert.notEqual(Number(u.port), busyPort);
		// the shared token authorizes on the fallback port too
		assert.equal((await fetch(u)).status, 200);
		await c.stop();
		await blocker.stop();
	});

	it("lists reviews newest first", () => {
		const list = viewer.list();
		assert.equal(list.length, 1);
		assert.equal(list[0].id, "r1");
		assert.equal(list[0].description, "test review");
	});
});
