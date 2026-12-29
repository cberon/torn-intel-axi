import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { decode, encode } from "@toon-format/toon";
import { setupIntegrations } from "../src/setup.js";

let server: http.Server;
let base: string;
let requests = 0;

before(async () => {
  server = http.createServer((request, response) => {
    requests += 1;
    const url = new URL(request.url ?? "/", "http://x");
    const json = (value: unknown, status = 200): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (url.pathname === "/api/v1/public/stats") {
      json({ playersIndexed: 5, watchedFactions: 2 });
      return;
    }
    if (url.pathname === "/api/v1/news/public") {
      json({ articles: [] });
      return;
    }
    if (url.pathname === "/api/v1/public/foreign-stock") {
      if (request.headers["x-torn-intel-key"] !== "k") {
        json({ error: "x", code: "unauthorized" }, 401);
        return;
      }
      json({
        generatedAt: "t",
        countries: [{
          country: "mex",
          updatedAt: "u",
          items: [
            { itemId: 206, itemName: "Xanax", quantity: 45, cost: 250000, profitPerItem: 570000 },
            { itemId: 1, itemName: "Flower, red", quantity: 0, cost: 10, profitPerItem: 5 },
          ],
        }],
      });
      return;
    }
    if (url.pathname === "/api/v1/public/registered") {
      json({ registered: true });
      return;
    }
    if (url.pathname === "/api/v1/foreign-stock/travel-table") {
      json({
        timestamp: 1,
        stocks: {
          mex: {
            update: 1,
            stocks: [
              { id: 206, name: "Xanax", quantity: 45, cost: 250000 },
              { id: 1, name: "Flower", quantity: 10, cost: 10 },
            ],
          },
        },
      });
      return;
    }
    json({ code: "not_found" }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

const run = (args: string[], env: Record<string, string> = {}): Promise<RunResult> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ["dist/bin/torn-intel.js", ...args],
      {
        env: { ...process.env, TORN_INTEL_BASE_URL: base, ...env },
        encoding: "utf8",
      },
      (error, stdout, stderr) => resolve({
        status: typeof error?.code === "number" ? error.code : 0,
        stdout,
        stderr,
      }),
    );
  });

test("TOON round-trips conforming edge cases", () => {
  const value = {
    empty: [],
    emptyObjects: [{}],
    special: ["#tag", "+1", Number.NaN, Number.POSITIVE_INFINITY],
  };
  assert.deepEqual(decode(encode(value)), {
    empty: [],
    emptyObjects: [{}],
    special: ["#tag", "+1", null, null],
  });
  assert.equal(encode({ empty: [] }), "empty: []");
});

test("version fast paths are bare", async () => {
  for (const flag of ["-v", "-V", "--version"]) {
    const result = await run([flag]);
    assert.equal(result.stdout.trim(), "0.1.0");
    assert.equal(result.status, 0);
  }
});

test("home shows live stats", async () => {
  assert.match((await run([])).stdout, /playersIndexed: 5/);
});

test("stock without key errors with help", async () => {
  const result = await run(["stock"]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /TORN_INTEL_KEY/);
});

test("stock filters and counts", async () => {
  const result = await run(["stock", "--in-stock"], { TORN_INTEL_KEY: "k" });
  assert.match(result.stdout, /count: 1 of 1 matching \(2 total\)/);
});

test("stock empty state", async () => {
  const result = await run(["stock", "--item", "nope"], { TORN_INTEL_KEY: "k" });
  assert.match(result.stdout, /0 items match/);
});

test("unknown flag exits 2 with valid flags", async () => {
  const result = await run(["stock", "--bogus"]);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /valid flags: .*--country/);
});

test("unknown stock subcommand exits 2 without a request", async () => {
  const beforeRequests = requests;
  const result = await run(["stock", "historyish"], { TORN_INTEL_KEY: "k" });
  assert.equal(result.status, 2);
  assert.equal(requests, beforeRequests);
  assert.match(result.stdout, /unexpected argument historyish/);
});

test("semantic stock errors exit before API calls", async () => {
  for (const args of [
    ["stock", "--sort", "nope"],
    ["stock", "--fields", "nope"],
    ["stock", "--limit", "nope"],
  ]) {
    const beforeRequests = requests;
    const result = await run(args, { TORN_INTEL_KEY: "k" });
    assert.equal(result.status, 2);
    assert.equal(requests, beforeRequests);
  }
});

test("registered validates input", async () => {
  assert.equal((await run(["registered", "abc"])).status, 2);
  assert.match((await run(["registered", "5"])).stdout, /registered: true/);
});

test("travel truncation explains how to reveal all items", async () => {
  const result = await run(["travel-table", "--country", "mex", "--limit", "1"], { TORN_INTEL_KEY: "k" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /count: 1 of 2 total/);
  assert.match(result.stdout, /--limit 2.*for all 2/);
});

test("setup installs and repairs integrations idempotently", async () => {
  const root = await mkdtemp(join(tmpdir(), "torn-intel-"));
  try {
    await mkdir(join(root, ".codex"), { recursive: true });
    await writeFile(
      join(root, ".codex", "config.toml"),
      "[features]\nstreaming = true\n\n[projects]\ntrust_level = \"trusted\"\n",
      "utf8",
    );
    const agents = ["claude", "codex", "opencode", "copilot"] as const;
    const first = await setupIntegrations(agents, "project", root);
    const second = await setupIntegrations(agents, "project", root);
    assert.equal(first.changed.length, 5);
    assert.deepEqual(second.changed, []);
    assert.deepEqual(second.unchanged, first.changed);
    assert.equal(
      (await readFile(join(root, ".claude", "settings.json"), "utf8")).includes("session-start"),
      true,
    );
    const codexConfig = await readFile(join(root, ".codex", "config.toml"), "utf8");
    assert.match(codexConfig, /\[features\]\nhooks = true\nstreaming = true\n\n\[projects\]/);
    const plugin = await readFile(join(root, ".opencode", "plugins", "torn-intel.mjs"), "utf8");
    assert.match(plugin, /execFileSync\(executable, \[\.\.\.args, "session-start"\]/);
    const skill = await readFile(join(root, ".github", "skills", "torn-intel", "SKILL.md"), "utf8");
    assert.match(skill, /^---\nname: torn-intel\n/);
    assert.match(skill, /npm exec --yes --package torn-intel-cli/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("copilot setup uses the personal skill directory for user scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "torn-intel-"));
  try {
    const result = await setupIntegrations(["copilot"], "user", root, root);
    assert.equal(result.changed.length, 1);
    assert.equal(result.unchanged.length, 0);
    assert.equal(result.changed[0]?.endsWith(join(".copilot", "skills", "torn-intel", "SKILL.md")), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session-start succeeds when ambient data is unavailable", async () => {
  const result = await run(["session-start"], { TORN_INTEL_BASE_URL: "http://127.0.0.1:1" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /stats: "unavailable:/);
});
