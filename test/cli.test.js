import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { toon } from "../src/toon.js";

let server, base;
before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const j = (o, c = 200) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u.pathname === "/api/v1/public/stats") return j({ playersIndexed: 5, watchedFactions: 2 });
    if (u.pathname === "/api/v1/public/foreign-stock") {
      if (req.headers["x-torn-intel-key"] !== "k") return j({ error: "x", code: "unauthorized" }, 401);
      return j({ generatedAt: "t", countries: [{ country: "mex", updatedAt: "u", items: [
        { itemId: 206, itemName: "Xanax", quantity: 45, cost: 250000, profitPerItem: 570000 },
        { itemId: 1, itemName: "Flower, red", quantity: 0, cost: 10, profitPerItem: 5 }] }] });
    }
    if (u.pathname === "/api/v1/public/registered") return j({ registered: true });
    j({ code: "not_found" }, 404);
  });
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const run = (args, env = {}) => new Promise((resolve) => {
  execFile("node", ["bin/torn-intel.js", ...args], { env: { ...process.env, TORN_INTEL_BASE_URL: base, ...env }, encoding: "utf8" },
    (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
});

test("toon tabular + quoting", () => {
  assert.equal(toon({ a: [{ x: 1, y: "a,b" }] }), 'a[1]{x,y}:\n  1,"a,b"');
});
test("version fast path", async () => assert.equal((await run(["--version"])).stdout.trim(), "0.1.0"));
test("home shows live stats", async () => assert.match((await run([])).stdout, /playersIndexed: 5/));
test("stock without key errors with help", async () => {
  const r = await run(["stock"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /TORN_INTEL_KEY/);
});
test("stock filters and counts", async () => {
  const r = await run(["stock", "--in-stock"], { TORN_INTEL_KEY: "k" });
  assert.match(r.stdout, /count: 1 of 1 matching \(2 total\)/);
});
test("stock empty state", async () => {
  assert.match((await run(["stock", "--item", "nope"], { TORN_INTEL_KEY: "k" })).stdout, /0 items match/);
});
test("unknown flag exits 2 with valid flags", async () => {
  const r = await run(["stock", "--bogus"]);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /valid flags: .*--country/);
});
test("registered validates input", async () => {
  assert.equal((await run(["registered", "abc"])).status, 2);
  assert.match((await run(["registered", "5"])).stdout, /registered: true/);
});
