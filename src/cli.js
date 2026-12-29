import { writeFile } from "node:fs/promises";
import os from "node:os";
import { toon } from "./toon.js";
import { VERSION } from "./version.js";

const BASE = (process.env.TORN_INTEL_BASE_URL || "https://torn-intel.com").replace(/\/$/, "");
const KEY = process.env.TORN_INTEL_KEY;
const DESCRIPTION = "Query Torn Intel (Torn City faction intel): coverage stats, abroad stock, travel table, news";

class UsageError extends Error {}
class ApiError extends Error {
  constructor(msg, help) { super(msg); this.help = help; }
}

const out = (o) => console.log(toon(o));
const trunc = (s, n, full) => {
  s = String(s ?? "");
  return full || s.length <= n ? s : `${s.slice(0, n)}... (truncated, ${s.length} chars total)`;
};
const iso = (sec) => new Date(sec * 1000).toISOString();

async function api(path, query = {}, { gated = false, raw = false } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
  const headers = { accept: "application/json", "user-agent": `torn-intel-cli/${VERSION}` };
  if (KEY) headers["x-torn-intel-key"] = KEY;
  if (gated && !KEY) {
    throw new ApiError("this endpoint needs a client key; TORN_INTEL_KEY is not set",
      ["Set TORN_INTEL_KEY=<key> and retry", "Keys are issued manually and may be unavailable; open endpoints: stats, forum-stats, registered, news"]);
  }
  let res;
  try { res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) }); }
  catch { throw new ApiError(`could not reach ${BASE}`, ["Check network access or TORN_INTEL_BASE_URL and retry"]); }
  if (res.ok) return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
  let body = {};
  try { body = await res.json(); } catch { /* non-JSON error */ }
  const detail = body.message || body.error || `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403)
    throw new ApiError(`${res.status === 401 ? "client key missing or not approved" : "client key withdrawn or not scoped to this endpoint"} (not transient)`,
      ["Do not retry; use a valid TORN_INTEL_KEY or an open endpoint"]);
  if (res.status === 429)
    throw new ApiError(`rate limited; retry after ${res.headers.get("retry-after") ?? "?"}s`, ["Wait the stated time before retrying; do not retry immediately"]);
  throw new ApiError(detail, body.resolution ? [body.resolution] : undefined);
}

const int = (v, name) => {
  if (!/^\d+$/.test(String(v ?? ""))) throw new UsageError(`${name} must be a non-negative integer`);
  return Number(v);
};
const pickFields = (rows, flag, defaults, all) => {
  const f = flag ? flag.split(",").map((s) => s.trim()).filter(Boolean) : defaults;
  const bad = f.filter((x) => !all.includes(x));
  if (bad.length) throw new UsageError(`unknown field ${bad.join(",")}; available: ${all.join(",")}`);
  return rows.map((r) => Object.fromEntries(f.map((k) => [k, r[k]])));
};
const limitOf = (v, d) => (v === undefined ? d : int(v, "--limit"));

const STOCK_FIELDS = ["country", "itemId", "itemName", "category", "quantity", "cost", "marketValue", "profitPerItem", "updatedAt"];

const commands = {
  stats: {
    desc: "Platform coverage counters (players indexed, factions watched/registered/scanned)",
    flags: {}, examples: ["torn-intel stats"],
    async run() { out({ stats: await api("/api/v1/public/stats") }); },
  },
  "forum-stats": {
    desc: "Four counters for forum/Discord posts (factions, Pro factions, watched, spied players)",
    flags: {}, examples: ["torn-intel forum-stats"],
    async run() { out({ stats: await api("/api/v1/public/forum-stats") }); },
  },
  registered: {
    desc: "Whether a Torn player ID has a Torn Intel account",
    args: "<playerId>", flags: {}, examples: ["torn-intel registered 2353554"],
    async run({ pos }) {
      if (!pos[0]) throw new UsageError("playerId is required");
      const id = int(pos[0], "playerId");
      const r = await api("/api/v1/public/registered", { playerId: id });
      out({ playerId: id, registered: r.registered });
    },
  },
  news: {
    desc: "Changelog/announcements, newest first; pass an id for one article",
    args: "[id]", flags: { limit: "max rows (default 10)", full: "show full content (detail view)" },
    examples: ["torn-intel news", "torn-intel news 12 --full"],
    async run({ pos, flags }) {
      const { articles = [] } = await api("/api/v1/news/public");
      if (pos[0] !== undefined) {
        const a = articles.find((x) => String(x.id) === pos[0]);
        if (!a) throw new ApiError(`no article with id ${pos[0]}`, ["Run `torn-intel news` to list ids"]);
        const truncated = !flags.full && String(a.content ?? "").length > 800;
        out({ article: { id: a.id, title: a.title, tag: a.tag, published: a.published_at, image_url: a.image_url ?? null, content: trunc(a.content, 800, flags.full) },
          ...(truncated ? { help: [`Run \`torn-intel news ${a.id} --full\` to see complete content`] } : {}) });
        return;
      }
      if (!articles.length) return out({ articles: "0 published articles" });
      const lim = limitOf(flags.limit, 10);
      const rows = articles.slice(0, lim).map((a) => ({ id: a.id, title: a.title, tag: a.tag, published: String(a.published_at).slice(0, 10) }));
      out({ count: `${rows.length} of ${articles.length} total`, articles: rows,
        help: [...(rows.length < articles.length ? [`Run \`torn-intel news --limit ${articles.length}\` for all ${articles.length}`] : []), "Run `torn-intel news <id>` for an article"] });
    },
  },
  stock: {
    desc: "Live abroad stock flattened to rows, sorted by profit (needs TORN_INTEL_KEY). Subcommand: history",
    args: "[history]",
    flags: { country: "country code filter (e.g. mex)", item: "item id or name substring", "min-profit": "minimum profitPerItem",
      "in-stock": "only quantity > 0", sort: "profit|cost|quantity (default profit)", limit: "max rows (default 25)",
      fields: `comma list; default country,itemName,quantity,cost,profitPerItem; all: ${STOCK_FIELDS.join(",")}` },
    examples: ["torn-intel stock --in-stock --limit 10", "torn-intel stock --country mex --item xanax", "torn-intel stock --min-profit 100000 --fields country,itemName,profitPerItem"],
    async run({ pos, flags }) {
      const data = await api("/api/v1/public/foreign-stock", {}, { gated: true });
      let rows = (data.countries ?? []).flatMap((c) => (c.items ?? []).map((i) => ({ country: c.country, updatedAt: c.updatedAt, ...i })));
      const total = rows.length;
      if (flags.country) rows = rows.filter((r) => r.country === flags.country.toLowerCase());
      if (flags.item) {
        const q = String(flags.item).toLowerCase();
        rows = rows.filter((r) => String(r.itemId) === q || String(r.itemName).toLowerCase().includes(q));
      }
      if (flags["min-profit"] !== undefined) rows = rows.filter((r) => r.profitPerItem >= int(flags["min-profit"], "--min-profit"));
      if (flags["in-stock"]) rows = rows.filter((r) => r.quantity > 0);
      const sorts = { profit: "profitPerItem", cost: "cost", quantity: "quantity" };
      const sk = sorts[flags.sort ?? "profit"];
      if (!sk) throw new UsageError("--sort must be one of profit,cost,quantity");
      rows.sort((a, b) => (sk === "cost" ? a[sk] - b[sk] : b[sk] - a[sk]));
      const matched = rows.length;
      if (!matched) return out({ stock: `0 items match (of ${total} total abroad)`, generatedAt: data.generatedAt });
      const shown = rows.slice(0, limitOf(flags.limit, 25));
      out({ generatedAt: data.generatedAt, count: `${shown.length} of ${matched} matching (${total} total)`,
        stock: pickFields(shown, flags.fields, ["country", "itemName", "quantity", "cost", "profitPerItem"], STOCK_FIELDS),
        help: [...(shown.length < matched ? [`Run \`torn-intel stock --limit ${matched}\` for all ${matched}`] : []),
          "Run `torn-intel stock history --item <itemId> --country <code>` for a time-series"] });
    },
  },
  "stock history": {
    hidden: true, desc: "Observed quantity/price series for one item in one country (needs TORN_INTEL_KEY)",
    flags: { item: "item id (required)", country: "country code (required)", hours: "window 1-48 (default 24)", limit: "latest N points (default 24)" },
    examples: ["torn-intel stock history --item 206 --country mex --hours 12"],
    async run({ flags }) {
      if (flags.item === undefined || !flags.country) throw new UsageError("--item and --country are required");
      const r = await api("/api/v1/public/foreign-stock/history",
        { itemId: int(flags.item, "--item"), country: flags.country.toLowerCase(), hours: flags.hours && int(flags.hours, "--hours") }, { gated: true });
      const pts = r.points ?? [];
      if (!pts.length) return out({ history: `0 points for item ${r.itemId} in ${r.country} over ${r.hours}h` });
      const q = pts.map((p) => p.quantity);
      const shown = pts.slice(-limitOf(flags.limit, 24));
      out({ item: r.itemId, country: r.country, hours: r.hours,
        summary: { points: pts.length, qtyMin: Math.min(...q), qtyMax: Math.max(...q), qtyLatest: q.at(-1), costLatest: pts.at(-1).cost },
        count: `${shown.length} of ${pts.length} points (latest)`,
        points: shown.map((p) => ({ t: p.t, quantity: p.quantity, cost: p.cost, marketValue: p.marketValue })),
        ...(shown.length < pts.length ? { help: [`Run again with --limit ${pts.length} for all points`] } : {}) });
    },
  },
  "travel-table": {
    desc: "YATA/TornTools-compatible travel table (needs TORN_INTEL_KEY); summary per country, or items with --country",
    flags: { country: "country code to list items for", limit: "max item rows (default 50)" },
    examples: ["torn-intel travel-table", "torn-intel travel-table --country mex"],
    async run({ flags }) {
      const d = await api("/api/v1/foreign-stock/travel-table", {}, { gated: true });
      const st = d.stocks ?? {};
      if (!flags.country) {
        const rows = Object.entries(st).map(([c, v]) => ({ country: c, items: (v.stocks ?? []).length, updated: iso(v.update) }));
        if (!rows.length) return out({ travelTable: "0 countries reported" });
        return out({ timestamp: iso(d.timestamp), count: `${rows.length} countries`, countries: rows,
          help: ["Run `torn-intel travel-table --country <code>` for items"] });
      }
      const c = st[flags.country.toLowerCase()];
      if (!c) throw new ApiError(`unknown country ${flags.country}`, [`Valid codes: ${Object.keys(st).join(" ")}`]);
      const items = c.stocks ?? [];
      const shown = items.slice(0, limitOf(flags.limit, 50));
      out({ country: flags.country.toLowerCase(), updated: iso(c.update), count: `${shown.length} of ${items.length} total`,
        items: shown.map((i) => ({ id: i.id, name: i.name, quantity: i.quantity, cost: i.cost })) });
    },
  },
  badge: {
    desc: "Download an embeddable badge image (stats|intel SVG, pro PNG) to a file",
    args: "<stats|intel|pro>", flags: { out: "output path (default ./torn-intel-<name>.svg|png)" },
    examples: ["torn-intel badge pro --out pro.png"],
    async run({ pos, flags }) {
      const map = { stats: ["/api/v1/stats-badge", "svg"], intel: ["/api/v1/intel-badge", "svg"], pro: ["/api/v1/public/pro-badge", "png"] };
      const m = map[pos[0]];
      if (!m) throw new UsageError("badge name must be one of stats,intel,pro");
      const buf = await api(m[0], {}, { raw: true });
      const path = flags.out || `torn-intel-${pos[0]}.${m[1]}`;
      await writeFile(path, buf);
      out({ saved: path, bytes: buf.length });
    },
  },
};

const GLOBAL_FLAGS = { help: "show help" };

function helpFor(name) {
  const c = commands[name];
  const fl = Object.entries(c.flags).map(([k, v]) => `--${k}: ${v}`);
  return { command: `torn-intel ${name}${c.args ? " " + c.args : ""}`, description: c.desc,
    ...(fl.length ? { flags: fl } : {}), examples: c.examples };
}

function parse(cmdName, args) {
  const spec = commands[cmdName].flags;
  const pos = [], flags = {};
  const valid = () => [...Object.keys(spec), ...Object.keys(GLOBAL_FLAGS)].map((f) => `--${f}`).join(", ");
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    if (k === "help") { flags.help = true; continue; }
    if (!(k in spec)) throw new UsageError(`unknown flag --${k} for \`${cmdName}\`; valid flags: ${valid()}`);
    const boolean = ["full", "in-stock"].includes(k);
    if (boolean) { flags[k] = inline === undefined ? true : inline !== "false"; continue; }
    const v = inline ?? args[++i];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`--${k} requires a value`);
    flags[k] = v;
  }
  return { pos, flags };
}

async function home() {
  const bin = process.argv[1] ? process.argv[1].replace(os.homedir(), "~") : "torn-intel";
  const o = { bin, description: DESCRIPTION, key: KEY ? "TORN_INTEL_KEY set" : "TORN_INTEL_KEY not set (stock, history, travel-table unavailable)" };
  try { o.stats = await api("/api/v1/public/stats"); } catch (e) { o.stats = `unavailable: ${e.message}`; }
  o.commands = Object.entries(commands).filter(([, c]) => !c.hidden).map(([n, c]) => ({ name: n, summary: c.desc.split(" (")[0].split(";")[0] }));
  o.help = ["Run `torn-intel <command> --help` for flags and examples", "Run `torn-intel registered <playerId>` to check an account"];
  out(o);
}

export async function main(argv) {
  try {
    if (argv.length === 0) return await home();
    if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
      return out({ description: DESCRIPTION, version: VERSION, commands: Object.keys(commands).filter((n) => !commands[n].hidden).map((n) => helpFor(n).command),
        env: ["TORN_INTEL_KEY: client key for gated endpoints", "TORN_INTEL_BASE_URL: override API base"] });
    }
    let name = argv[0], rest = argv.slice(1);
    if (name === "stock" && rest[0] === "history") { name = "stock history"; rest = rest.slice(1); }
    const cmd = commands[name];
    if (!cmd || cmd.hidden && name !== "stock history") {
      throw new UsageError(`unknown command ${argv[0]}; available: ${Object.keys(commands).filter((n) => !commands[n].hidden).join(", ")}`);
    }
    const { pos, flags } = parse(name, rest);
    const maxPos = cmd.args ? 1 : 0;
    if (pos.length > maxPos) throw new UsageError(`unexpected argument ${pos[maxPos]} for \`${name}\``);
    if (flags.help) return out(helpFor(name));
    await cmd.run({ pos, flags });
  } catch (e) {
    if (e instanceof UsageError) {
      console.log(toon({ error: e.message, help: ["Run `torn-intel --help` for usage"] }));
      process.exitCode = 2;
    } else if (e instanceof ApiError) {
      console.log(toon({ error: e.message, ...(e.help ? { help: e.help } : {}) }));
      process.exitCode = 1;
    } else {
      console.log(toon({ error: "unexpected failure" }));
      console.error(e);
      process.exitCode = 1;
    }
  }
}
