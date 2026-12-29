import { writeFile } from "node:fs/promises";
import os from "node:os";
import { setupIntegrations, type Agent, type SetupScope } from "./setup.js";
import { toon } from "./toon.js";
import { VERSION } from "./version.js";

const BASE = (process.env.TORN_INTEL_BASE_URL ?? "https://torn-intel.com").replace(/\/$/, "");
const KEY = process.env.TORN_INTEL_KEY;
const DESCRIPTION = "Query Torn Intel (Torn City faction intel): coverage stats, abroad stock, travel table, news";

type JsonObject = Record<string, unknown>;
type FlagValue = string | boolean;
type Flags = Record<string, FlagValue>;

interface ParsedArgs {
  pos: string[];
  flags: Flags;
}

interface CommandContext {
  pos: string[];
  flags: Flags;
}

interface CommandSpec {
  desc: string;
  flags: Record<string, string>;
  examples: string[];
  args?: string;
  hidden?: boolean;
  run: (context: CommandContext) => Promise<void>;
}

class UsageError extends Error {}

class ApiError extends Error {
  readonly help: string[] | undefined;

  constructor(message: string, help?: string[]) {
    super(message);
    this.help = help;
  }
}

const out = (value: unknown): void => {
  console.log(toon(value));
};

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNodeError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error;

const object = (value: unknown, field = "response"): JsonObject => {
  if (!isObject(value)) throw new ApiError(`${field} is not an object`);
  return value;
};

const array = (value: unknown, field: string): unknown[] => {
  if (!Array.isArray(value)) throw new ApiError(`${field} is not an array`);
  return value;
};

const text = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new ApiError(`${field} is not a string`);
  return value;
};

const number = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ApiError(`${field} is not a number`);
  return value;
};

const nullableText = (value: unknown, field: string): string | null =>
  value === null || value === undefined ? null : text(value, field);

const trunc = (value: unknown, length: number, full: boolean): string => {
  const source = String(value ?? "");
  return full || source.length <= length
    ? source
    : `${source.slice(0, length)}... (truncated, ${source.length} chars total)`;
};

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

interface ApiOptions {
  gated?: boolean;
  raw?: boolean;
}

async function api(path: string, query: Record<string, string | number | undefined> = {}, options: ApiOptions = {}): Promise<unknown> {
  const { gated = false, raw = false } = options;
  const url = new URL(BASE + path);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": `torn-intel-cli/${VERSION}`,
  };
  if (KEY) headers["x-torn-intel-key"] = KEY;
  if (gated && !KEY) {
    throw new ApiError(
      "this endpoint needs a client key; TORN_INTEL_KEY is not set",
      ["Set TORN_INTEL_KEY=<key> and retry", "Keys are issued manually and may be unavailable; open endpoints: stats, forum-stats, registered, news"],
    );
  }

  let response: Response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new ApiError(`could not reach ${BASE}`, ["Check network access or TORN_INTEL_BASE_URL and retry"]);
  }

  if (response.ok) {
    return raw ? Buffer.from(await response.arrayBuffer()) : await response.json();
  }

  let body: JsonObject = {};
  try {
    body = object(await response.json(), "error response");
  } catch {
    // The status code remains actionable for non-JSON errors.
  }
  const detail = text(body.message ?? body.error ?? `HTTP ${response.status}`, "error detail");
  if (response.status === 401 || response.status === 403) {
    throw new ApiError(
      `${response.status === 401 ? "client key missing or not approved" : "client key withdrawn or not scoped to this endpoint"} (not transient)`,
      ["Do not retry; use a valid TORN_INTEL_KEY or an open endpoint"],
    );
  }
  if (response.status === 429) {
    throw new ApiError(
      `rate limited; retry after ${response.headers.get("retry-after") ?? "?"}s`,
      ["Wait the stated time before retrying; do not retry immediately"],
    );
  }
  throw new ApiError(detail, typeof body.resolution === "string" ? [body.resolution] : undefined);
}

const int = (value: FlagValue | undefined, name: string): number => {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new UsageError(`${name} must be a non-negative integer`);
  }
  return Number(value);
};

const flagText = (flags: Flags, name: string): string | undefined => {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new UsageError(`--${name} requires a value`);
  return value;
};

const isAgentSelection = (value: string): value is Agent | "all" =>
  value === "claude"
  || value === "codex"
  || value === "opencode"
  || value === "copilot"
  || value === "all";

const isSetupScope = (value: string): value is SetupScope =>
  value === "project" || value === "user";

const pickFields = (
  rows: JsonObject[],
  flag: string | undefined,
  defaults: string[],
  allowed: readonly string[],
): JsonObject[] => {
  const fields = flag
    ? flag.split(",").map((field) => field.trim()).filter(Boolean)
    : defaults;
  if (fields.length === 0) throw new UsageError("--fields must include at least one field");
  const unknown = fields.filter((field) => !allowed.includes(field));
  if (unknown.length > 0) {
    throw new UsageError(`unknown field ${unknown.join(",")}; available: ${allowed.join(",")}`);
  }
  return rows.map((row) => Object.fromEntries(fields.map((field) => [field, row[field] ?? null])));
};

const limitOf = (value: FlagValue | undefined, fallback: number): number =>
  value === undefined ? fallback : int(value, "--limit");

const STOCK_FIELDS = ["country", "itemId", "itemName", "category", "quantity", "cost", "marketValue", "profitPerItem", "updatedAt"] as const;

const parseStockRows = (value: unknown): { generatedAt: string; rows: JsonObject[] } => {
  const data = object(value, "foreign-stock response");
  const generatedAt = text(data.generatedAt, "generatedAt");
  const countries = array(data.countries, "countries");
  const rows = countries.flatMap((countryValue, countryIndex) => {
    const country = object(countryValue, `countries[${countryIndex}]`);
    const code = text(country.country, `countries[${countryIndex}].country`);
    const updatedAt = text(country.updatedAt, `countries[${countryIndex}].updatedAt`);
    return array(country.items, `countries[${countryIndex}].items`).map((itemValue, itemIndex) => {
      const item = object(itemValue, `countries[${countryIndex}].items[${itemIndex}]`);
      return {
        country: code,
        updatedAt,
        itemId: number(item.itemId, "itemId"),
        itemName: text(item.itemName, "itemName"),
        category: nullableText(item.category, "category"),
        quantity: number(item.quantity, "quantity"),
        cost: number(item.cost, "cost"),
        marketValue: item.marketValue === undefined ? null : number(item.marketValue, "marketValue"),
        profitPerItem: number(item.profitPerItem, "profitPerItem"),
      };
    });
  });
  return { generatedAt, rows };
};

const commands: Record<string, CommandSpec> = {
  stats: {
    desc: "Platform coverage counters (players indexed, factions watched/registered/scanned)",
    flags: {},
    examples: ["torn-intel stats"],
    async run() {
      out({ stats: object(await api("/api/v1/public/stats"), "stats response") });
    },
  },
  "forum-stats": {
    desc: "Four counters for forum/Discord posts (factions, Pro factions, watched, spied players)",
    flags: {},
    examples: ["torn-intel forum-stats"],
    async run() {
      out({ stats: object(await api("/api/v1/public/forum-stats"), "forum-stats response") });
    },
  },
  registered: {
    desc: "Whether a Torn player ID has a Torn Intel account",
    args: "<playerId>",
    flags: {},
    examples: ["torn-intel registered 2353554"],
    async run({ pos }) {
      if (pos[0] === undefined) throw new UsageError("playerId is required");
      const id = int(pos[0], "playerId");
      const response = object(await api("/api/v1/public/registered", { playerId: id }), "registered response");
      if (typeof response.registered !== "boolean") throw new ApiError("registered is not a boolean");
      out({ playerId: id, registered: response.registered });
    },
  },
  news: {
    desc: "Changelog/announcements, newest first; pass an id for one article",
    args: "[id]",
    flags: { limit: "max rows (default 10)", full: "show full content (detail view)" },
    examples: ["torn-intel news", "torn-intel news 12 --full"],
    async run({ pos, flags }) {
      const limit = pos[0] === undefined ? limitOf(flags.limit, 10) : undefined;
      const response = object(await api("/api/v1/news/public"), "news response");
      const articles = array(response.articles ?? [], "articles").map((value, index) => {
        const article = object(value, `articles[${index}]`);
        return {
          id: number(article.id, "article.id"),
          title: text(article.title, "article.title"),
          tag: nullableText(article.tag, "article.tag"),
          published_at: text(article.published_at, "article.published_at"),
          image_url: nullableText(article.image_url, "article.image_url"),
          content: nullableText(article.content, "article.content"),
        };
      });
      if (pos[0] !== undefined) {
        const article = articles.find((candidate) => String(candidate.id) === pos[0]);
        if (!article) throw new ApiError(`no article with id ${pos[0]}`, ["Run `torn-intel news` to list ids"]);
        const full = flags.full === true;
        const truncated = !full && (article.content?.length ?? 0) > 800;
        out({
          article: {
            id: article.id,
            title: article.title,
            tag: article.tag,
            published: article.published_at,
            image_url: article.image_url,
            content: trunc(article.content, 800, full),
          },
          ...(truncated ? { help: [`Run \`torn-intel news ${article.id} --full\` to see complete content`] } : {}),
        });
        return;
      }
      if (articles.length === 0) {
        out({ articles: "0 published articles" });
        return;
      }
      const rows = articles.slice(0, limit).map((article) => ({
        id: article.id,
        title: article.title,
        tag: article.tag,
        published: article.published_at.slice(0, 10),
      }));
      out({
        count: `${rows.length} of ${articles.length} total`,
        articles: rows,
        help: [
          ...(rows.length < articles.length ? [`Run \`torn-intel news --limit ${articles.length}\` for all ${articles.length}`] : []),
          "Run `torn-intel news <id>` for an article",
        ],
      });
    },
  },
  stock: {
    desc: "Live abroad stock flattened to rows, sorted by profit (needs TORN_INTEL_KEY). Subcommand: history",
    args: "",
    flags: {
      country: "country code filter (e.g. mex)",
      item: "item id or name substring",
      "min-profit": "minimum profitPerItem",
      "in-stock": "only quantity > 0",
      sort: "profit|cost|quantity (default profit)",
      limit: "max rows (default 25)",
      fields: `comma list; default country,itemName,quantity,cost,profitPerItem; all: ${STOCK_FIELDS.join(",")}`,
    },
    examples: [
      "torn-intel stock --in-stock --limit 10",
      "torn-intel stock --country mex --item xanax",
      "torn-intel stock --min-profit 100000 --fields country,itemName,profitPerItem",
    ],
    async run({ flags }) {
      const sortName = flagText(flags, "sort") ?? "profit";
      const sortKey = sortName === "profit"
        ? "profitPerItem"
        : sortName === "cost"
          ? "cost"
          : sortName === "quantity"
            ? "quantity"
            : undefined;
      if (!sortKey) throw new UsageError("--sort must be one of profit,cost,quantity");
      const limit = limitOf(flags.limit, 25);
      const minimumProfit = flags["min-profit"] === undefined
        ? undefined
        : int(flags["min-profit"], "--min-profit");
      const countryFilter = flagText(flags, "country")?.toLowerCase();
      const itemFilter = flagText(flags, "item")?.toLowerCase();
      const fields = flagText(flags, "fields");
      if (fields !== undefined) pickFields([], fields, [], STOCK_FIELDS);

      const data = parseStockRows(await api("/api/v1/public/foreign-stock", {}, { gated: true }));
      let rows = data.rows;
      const total = rows.length;
      if (countryFilter) rows = rows.filter((row) => row.country === countryFilter);
      if (itemFilter) {
        rows = rows.filter((row) =>
          String(row.itemId) === itemFilter || String(row.itemName).toLowerCase().includes(itemFilter));
      }
      if (minimumProfit !== undefined) rows = rows.filter((row) => number(row.profitPerItem, "profitPerItem") >= minimumProfit);
      if (flags["in-stock"] === true) rows = rows.filter((row) => number(row.quantity, "quantity") > 0);
      rows.sort((left, right) => {
        const leftValue = number(left[sortKey], sortKey);
        const rightValue = number(right[sortKey], sortKey);
        return sortKey === "cost" ? leftValue - rightValue : rightValue - leftValue;
      });
      const matched = rows.length;
      if (matched === 0) {
        out({ stock: `0 items match (of ${total} total abroad)`, generatedAt: data.generatedAt });
        return;
      }
      const shown = rows.slice(0, limit);
      out({
        generatedAt: data.generatedAt,
        count: `${shown.length} of ${matched} matching (${total} total)`,
        stock: pickFields(shown, fields, ["country", "itemName", "quantity", "cost", "profitPerItem"], STOCK_FIELDS),
        help: [
          ...(shown.length < matched ? [`Run \`torn-intel stock --limit ${matched}\` for all ${matched}`] : []),
          "Run `torn-intel stock history --item <itemId> --country <code>` for a time-series",
        ],
      });
    },
  },
  "stock history": {
    hidden: true,
    desc: "Observed quantity/price series for one item in one country (needs TORN_INTEL_KEY)",
    flags: {
      item: "item id (required)",
      country: "country code (required)",
      hours: "window 1-48 (default 24)",
      limit: "latest N points (default 24)",
    },
    examples: ["torn-intel stock history --item 206 --country mex --hours 12"],
    async run({ flags }) {
      const item = int(flags.item, "--item");
      const country = flagText(flags, "country");
      if (!country) throw new UsageError("--item and --country are required");
      const hours = flags.hours === undefined ? undefined : int(flags.hours, "--hours");
      if (hours !== undefined && (hours < 1 || hours > 48)) throw new UsageError("--hours must be between 1 and 48");
      const limit = limitOf(flags.limit, 24);
      const response = object(
        await api("/api/v1/public/foreign-stock/history", {
          itemId: item,
          country: country.toLowerCase(),
          hours,
        }, { gated: true }),
        "history response",
      );
      const responseItem = number(response.itemId, "itemId");
      const responseCountry = text(response.country, "country");
      const responseHours = number(response.hours, "hours");
      const points = array(response.points ?? [], "points").map((value, index) => {
        const point = object(value, `points[${index}]`);
        return {
          t: text(point.t, "point.t"),
          quantity: number(point.quantity, "point.quantity"),
          cost: number(point.cost, "point.cost"),
          marketValue: number(point.marketValue, "point.marketValue"),
        };
      });
      if (points.length === 0) {
        out({ history: `0 points for item ${responseItem} in ${responseCountry} over ${responseHours}h` });
        return;
      }
      const quantities = points.map((point) => point.quantity);
      const shown = points.slice(-limit);
      const latest = points.at(-1);
      if (!latest) throw new ApiError("history points became unavailable");
      out({
        item: responseItem,
        country: responseCountry,
        hours: responseHours,
        summary: {
          points: points.length,
          qtyMin: Math.min(...quantities),
          qtyMax: Math.max(...quantities),
          qtyLatest: latest.quantity,
          costLatest: latest.cost,
        },
        count: `${shown.length} of ${points.length} points (latest)`,
        points: shown,
        ...(shown.length < points.length ? { help: [`Run again with --limit ${points.length} for all points`] } : {}),
      });
    },
  },
  "travel-table": {
    desc: "YATA/TornTools-compatible travel table (needs TORN_INTEL_KEY); summary per country, or items with --country",
    flags: { country: "country code to list items for", limit: "max item rows (default 50)" },
    examples: ["torn-intel travel-table", "torn-intel travel-table --country mex"],
    async run({ flags }) {
      const countryFilter = flagText(flags, "country")?.toLowerCase();
      const limit = limitOf(flags.limit, 50);
      const response = object(await api("/api/v1/foreign-stock/travel-table", {}, { gated: true }), "travel-table response");
      const stocks = object(response.stocks ?? {}, "stocks");
      const timestamp = number(response.timestamp, "timestamp");
      if (!countryFilter) {
        const countries = Object.entries(stocks).map(([country, value]) => {
          const data = object(value, `stocks.${country}`);
          return {
            country,
            items: array(data.stocks ?? [], `stocks.${country}.stocks`).length,
            updated: iso(number(data.update, `stocks.${country}.update`)),
          };
        });
        if (countries.length === 0) {
          out({ travelTable: "0 countries reported" });
          return;
        }
        out({
          timestamp: iso(timestamp),
          count: `${countries.length} countries`,
          countries,
          help: ["Run `torn-intel travel-table --country <code>` for items"],
        });
        return;
      }
      const countryValue = stocks[countryFilter];
      if (!countryValue) {
        throw new ApiError(`unknown country ${countryFilter}`, [`Valid codes: ${Object.keys(stocks).join(" ")}`]);
      }
      const country = object(countryValue, `stocks.${countryFilter}`);
      const items = array(country.stocks ?? [], `stocks.${countryFilter}.stocks`).map((value, index) => {
        const item = object(value, `stocks.${countryFilter}.stocks[${index}]`);
        return {
          id: number(item.id, "item.id"),
          name: text(item.name, "item.name"),
          quantity: number(item.quantity, "item.quantity"),
          cost: number(item.cost, "item.cost"),
        };
      });
      const shown = items.slice(0, limit);
      out({
        country: countryFilter,
        updated: iso(number(country.update, "country.update")),
        count: `${shown.length} of ${items.length} total`,
        items: shown,
        ...(shown.length < items.length ? {
          help: [`Run \`torn-intel travel-table --country ${countryFilter} --limit ${items.length}\` for all ${items.length}`],
        } : {}),
      });
    },
  },
  badge: {
    desc: "Download an embeddable badge image (stats|intel SVG, pro PNG) to a file",
    args: "<stats|intel|pro>",
    flags: { out: "output path (default ./torn-intel-<name>.svg|png)" },
    examples: ["torn-intel badge pro --out pro.png"],
    async run({ pos, flags }) {
      const map = {
        stats: ["/api/v1/stats-badge", "svg"],
        intel: ["/api/v1/intel-badge", "svg"],
        pro: ["/api/v1/public/pro-badge", "png"],
      } as const;
      const name = pos[0];
      if (name !== "stats" && name !== "intel" && name !== "pro") {
        throw new UsageError("badge name must be one of stats,intel,pro");
      }
      const output = flagText(flags, "out") ?? `torn-intel-${name}.${map[name][1]}`;
      const value = await api(map[name][0], {}, { raw: true });
      if (!(value instanceof Buffer)) throw new ApiError("badge response is not binary");
      await writeFile(output, value);
      out({ saved: output, bytes: value.length });
    },
  },
  setup: {
    desc: "Install or repair opt-in agent integrations",
    flags: {
      agent: "claude|codex|opencode|copilot|all (default all)",
      scope: "project|user (default project)",
    },
    examples: [
      "torn-intel setup",
      "torn-intel setup --agent copilot --scope project",
      "torn-intel setup --agent claude --scope user",
    ],
    async run({ flags }) {
      const agent = flagText(flags, "agent") ?? "all";
      const scope = flagText(flags, "scope") ?? "project";
      if (!isAgentSelection(agent)) {
        throw new UsageError("--agent must be one of claude,codex,opencode,copilot,all");
      }
      if (!isSetupScope(scope)) {
        throw new UsageError("--scope must be one of project,user");
      }
      const agents: Agent[] = agent === "all"
        ? ["claude", "codex", "opencode", "copilot"]
        : [agent];
      const result = await setupIntegrations(agents, scope);
      out(result.changed.length > 0
        ? { configured: result.changed, unchanged: result.unchanged }
        : { setup: "already configured (no-op)", files: result.unchanged });
    },
  },
  "session-start": {
    hidden: true,
    desc: "Compact ambient context for agent session-start hooks",
    flags: {},
    examples: ["torn-intel session-start"],
    async run() {
      try {
        const response = await api("/api/v1/public/stats");
        out({ stats: object(response, "stats response"), help: ["Run `torn-intel --help` for commands"] });
      } catch (error) {
        out({
          stats: `unavailable: ${error instanceof Error ? error.message : "unknown error"}`,
          help: ["Run `torn-intel --help` for commands"],
        });
      }
    },
  },
};

const GLOBAL_FLAGS: Record<string, string> = { help: "show help" };

const helpFor = (name: string): JsonObject => {
  const command = commands[name];
  if (!command) throw new UsageError(`unknown command ${name}`);
  const flags = Object.entries(command.flags).map(([key, value]) => `--${key}: ${value}`);
  return {
    command: `torn-intel ${name}${command.args ? ` ${command.args}` : ""}`,
    description: command.desc,
    ...(flags.length > 0 ? { flags } : {}),
    examples: command.examples,
  };
};

const parse = (commandName: string, args: string[]): ParsedArgs => {
  const command = commands[commandName];
  if (!command) throw new UsageError(`unknown command ${commandName}`);
  const pos: string[] = [];
  const flags: Flags = {};
  const valid = [...Object.keys(command.flags), ...Object.keys(GLOBAL_FLAGS)]
    .map((flag) => `--${flag}`)
    .join(", ");
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!argument) continue;
    if (!argument.startsWith("--")) {
      pos.push(argument);
      continue;
    }
    const [rawName, inline] = argument.slice(2).split(/=(.*)/s);
    const name = rawName ?? "";
    if (name === "help") {
      flags.help = true;
      continue;
    }
    if (!(name in command.flags)) {
      throw new UsageError(`unknown flag --${name} for \`${commandName}\`; valid flags: ${valid}`);
    }
    const boolean = ["full", "in-stock"].includes(name);
    if (boolean) {
      if (inline !== undefined && inline !== "true" && inline !== "false") {
        throw new UsageError(`--${name} must be true or false`);
      }
      flags[name] = inline === undefined ? true : inline === "true";
      continue;
    }
    const value = inline ?? args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`--${name} requires a value`);
    flags[name] = value;
    index += 1;
  }
  return { pos, flags };
};

const home = async (): Promise<void> => {
  const bin = process.argv[1] ? process.argv[1].replace(os.homedir(), "~") : "torn-intel";
  const value: JsonObject = {
    bin,
    description: DESCRIPTION,
    key: KEY ? "TORN_INTEL_KEY set" : "TORN_INTEL_KEY not set (stock, history, travel-table unavailable)",
  };
  try {
    value.stats = object(await api("/api/v1/public/stats"), "stats response");
  } catch (error) {
    value.stats = `unavailable: ${error instanceof Error ? error.message : "unknown error"}`;
  }
  value.commands = Object.entries(commands)
    .filter(([, command]) => !command.hidden)
    .map(([name, command]) => ({ name, summary: command.desc.split(" (")[0]?.split(";")[0] ?? command.desc }));
  value.help = [
    "Run `torn-intel <command> --help` for flags and examples",
    "Run `torn-intel registered <playerId>` to check an account",
  ];
  out(value);
};

export async function main(argv: string[]): Promise<void> {
  try {
    if (argv.length === 0) {
      await home();
      return;
    }
    if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
      out({
        description: DESCRIPTION,
        version: VERSION,
        commands: Object.keys(commands)
          .filter((name) => !commands[name]?.hidden)
          .map((name) => helpFor(name).command),
        env: [
          "TORN_INTEL_KEY: client key for gated endpoints",
          "TORN_INTEL_BASE_URL: override API base",
        ],
      });
      return;
    }
    let name = argv[0] ?? "";
    let rest = argv.slice(1);
    if (name === "stock" && rest[0] === "history") {
      name = "stock history";
      rest = rest.slice(1);
    }
    const command = commands[name];
    if (!command || (command.hidden && name !== "stock history" && name !== "session-start")) {
      throw new UsageError(`unknown command ${argv[0]}; available: ${Object.keys(commands).filter((candidate) => !commands[candidate]?.hidden).join(", ")}`);
    }
    const { pos, flags } = parse(name, rest);
    const maximumPositionals = command.args === undefined || command.args === "" ? 0 : 1;
    if (pos.length > maximumPositionals) {
      throw new UsageError(`unexpected argument ${pos[maximumPositionals]} for \`${name}\``);
    }
    if (flags.help === true) {
      out(helpFor(name));
      return;
    }
    await command.run({ pos, flags });
  } catch (error) {
    if (error instanceof UsageError) {
      out({ error: error.message, help: ["Run `torn-intel --help` for usage"] });
      process.exitCode = 2;
      return;
    }
    if (error instanceof ApiError) {
      out({ error: error.message, ...(error.help ? { help: error.help } : {}) });
      process.exitCode = 1;
      return;
    }
    out({ error: "unexpected failure" });
    if (isNodeError(error)) console.error(error.message);
    else console.error(error);
    process.exitCode = 1;
  }
}
