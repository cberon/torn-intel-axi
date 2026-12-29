import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join, resolve } from "node:path";

export type Agent = "claude" | "codex" | "opencode" | "copilot";
export type SetupScope = "project" | "user";

interface JsonObject {
  [key: string]: unknown;
}

interface HookCommand {
  executable: string;
  args: string[];
  shell: string;
}

interface SetupFile {
  path: string;
  changed: boolean;
}

export interface SetupResult {
  changed: string[];
  unchanged: string[];
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = async (path: string): Promise<JsonObject> => {
  try {
    return ensureObject(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return {};
    throw error;
  }
};

const ensureObject = (value: unknown): JsonObject => {
  if (!isObject(value)) throw new Error("configuration root must be a JSON object");
  return value;
};

const isNodeError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error;

const writeJson = async (path: string, value: JsonObject): Promise<void> => {
  await mkdir(resolve(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};

const executableOnPath = async (path: string): Promise<boolean> => {
  const candidateNames = process.platform === "win32"
    ? ["torn-intel.cmd", "torn-intel.exe", "torn-intel.ps1", "torn-intel"]
    : ["torn-intel"];
  const pathEntries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    for (const name of candidateNames) {
      const candidate = join(entry, name);
      try {
        await access(candidate, constants.F_OK);
        if (resolve(candidate) === resolve(path)) return true;
      } catch {
        // Continue searching.
      }
    }
  }
  return false;
};

const quote = (value: string): string =>
  process.platform === "win32" ? `"${value.replaceAll('"', '\\"')}"` : JSON.stringify(value);

const hookCommand = async (): Promise<HookCommand> => {
  const executable = process.argv[1] ?? "torn-intel";
  if (await executableOnPath(executable)) {
    return {
      executable: "torn-intel",
      args: [],
      shell: "torn-intel",
    };
  }
  return {
    executable: process.execPath,
    args: [executable],
    shell: `${quote(process.execPath)} ${quote(executable)}`,
  };
};

const isManagedCommand = (value: unknown): value is string =>
  typeof value === "string" && value.includes("torn-intel") && value.includes("session-start");

const setupClaude = async (root: string, command: HookCommand): Promise<SetupFile> => {
  const path = join(root, ".claude", "settings.json");
  const config = await readJson(path);
  const hooks = isObject(config.hooks) ? config.hooks : {};
  const sessionStart = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
  const managedCommand = `${command.shell} session-start`;
  const existing = sessionStart.find((entry) =>
    isObject(entry)
    && Array.isArray(entry.hooks)
    && entry.hooks.some((hook) => isObject(hook) && isManagedCommand(hook.command)));
  let changed = false;
  if (isObject(existing) && Array.isArray(existing.hooks)) {
    for (const hook of existing.hooks) {
      if (isObject(hook) && isManagedCommand(hook.command) && hook.command !== managedCommand) {
        hook.command = managedCommand;
        changed = true;
        break;
      }
    }
  } else {
    sessionStart.push({
      matcher: "startup|resume|clear|compact",
      hooks: [{ type: "command", command: managedCommand, timeout: 10 }],
    });
    hooks.SessionStart = sessionStart;
    config.hooks = hooks;
    changed = true;
  }
  if (changed) await writeJson(path, config);
  return { path, changed };
};

const appendHooksFeature = (source: string): string => {
  if (/^\s*\[features\]\s*$/m.test(source)) {
    if (/^\s*hooks\s*=/m.test(source)) return source.replace(/^\s*hooks\s*=.*$/m, "hooks = true");
    return source.replace(/^\s*\[features\]\s*$/m, "[features]\nhooks = true");
  }
  return `${source.trimEnd()}\n\n[features]\nhooks = true\n`;
};

const setupCodex = async (root: string, command: HookCommand): Promise<SetupFile[]> => {
  const hookPath = join(root, ".codex", "hooks.json");
  const configPath = join(root, ".codex", "config.toml");
  const config = await readJson(hookPath);
  const sessionStart = Array.isArray(config.SessionStart) ? config.SessionStart : [];
  const managedCommand = `${command.shell} session-start`;
  const existing = sessionStart.find((entry) =>
    isObject(entry) && isManagedCommand(entry.command));
  let hookChanged = false;
  if (isObject(existing)) {
    if (existing.command !== managedCommand) {
      existing.command = managedCommand;
      hookChanged = true;
    }
  } else {
    sessionStart.push({ command: managedCommand });
    config.SessionStart = sessionStart;
    hookChanged = true;
  }
  if (hookChanged) await writeJson(hookPath, config);
  let toml = "";
  try {
    toml = await readFile(configPath, "utf8");
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") throw error;
  }
  const nextToml = appendHooksFeature(toml);
  const configChanged = nextToml !== toml;
  if (configChanged) {
    await mkdir(resolve(configPath, ".."), { recursive: true });
    await writeFile(configPath, nextToml, "utf8");
  }
  return [
    { path: hookPath, changed: hookChanged },
    { path: configPath, changed: configChanged },
  ];
};

const setupOpenCode = async (root: string, command: HookCommand): Promise<SetupFile> => {
  const path = join(root, ".opencode", "plugins", "torn-intel.mjs");
  const source = `import { execFileSync } from "node:child_process";

const executable = ${JSON.stringify(command.executable)};
const args = ${JSON.stringify(command.args)};

export const TornIntelPlugin = async () => ({
  "experimental.chat.system.transform": async (_input, output) => {
    try {
      const context = execFileSync(executable, [...args, "session-start"], {
        cwd: process.cwd(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (context) output.system.push(context);
    } catch {
      output.system.push("torn-intel: ambient context unavailable");
    }
  },
});
`;
  await mkdir(resolve(path, ".."), { recursive: true });
  let current = "";
  try {
    current = await readFile(path, "utf8");
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") throw error;
  }
  const changed = current !== source;
  if (changed) await writeFile(path, source, "utf8");
  return { path, changed };
};

const setupCopilot = async (root: string, scope: SetupScope): Promise<SetupFile> => {
  const skillRoot = scope === "project"
    ? join(root, ".github", "skills")
    : join(root, ".copilot", "skills");
  const path = join(skillRoot, "torn-intel", "SKILL.md");
  const source = `---
name: torn-intel
description: Query Torn Intel coverage, account registration, news, abroad stock, and travel tables with token-efficient TOON output.
---

# Torn Intel

Use the Torn Intel CLI for Torn City faction intelligence. Run commands without
interactive prompts. The CLI emits TOON to stdout and structured errors with
actionable help.

## Commands

Run the package without requiring a global install:

\`\`\`bash
npm exec --yes --package torn-intel-cli -- torn-intel
npm exec --yes --package torn-intel-cli -- torn-intel stats
npm exec --yes --package torn-intel-cli -- torn-intel registered <playerId>
npm exec --yes --package torn-intel-cli -- torn-intel news --limit 25
npm exec --yes --package torn-intel-cli -- torn-intel stock --in-stock --limit 10
npm exec --yes --package torn-intel-cli -- torn-intel stock history --item <itemId> --country <code>
npm exec --yes --package torn-intel-cli -- torn-intel travel-table --country <code>
\`\`\`

Set \`TORN_INTEL_KEY\` for stock, stock history, and travel-table commands. These
commands do not prompt for credentials.

## Discovery

Run \`npm exec --yes --package torn-intel-cli -- torn-intel --help\` for the
command index. Append a command and \`--help\` for flags, defaults, and examples:

\`\`\`bash
npm exec --yes --package torn-intel-cli -- torn-intel <command> --help
\`\`\`
`;
  await mkdir(join(skillRoot, "torn-intel"), { recursive: true });
  let current = "";
  try {
    current = await readFile(path, "utf8");
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") throw error;
  }
  const changed = current !== source;
  if (changed) await writeFile(path, source, "utf8");
  return { path, changed };
};

export const setupIntegrations = async (
  agents: readonly Agent[],
  scope: SetupScope,
  cwd = process.cwd(),
  home = process.env.HOME ?? process.env.USERPROFILE ?? cwd,
): Promise<SetupResult> => {
  const root = scope === "project" ? cwd : resolve(home);
  const command = await hookCommand();
  const files: SetupFile[] = [];
  for (const agent of agents) {
    if (agent === "claude") files.push(await setupClaude(root, command));
    if (agent === "codex") files.push(...await setupCodex(root, command));
    if (agent === "opencode") files.push(await setupOpenCode(root, command));
    if (agent === "copilot") files.push(await setupCopilot(root, scope));
  }
  return {
    changed: files.filter((file) => file.changed).map((file) => file.path),
    unchanged: files.filter((file) => !file.changed).map((file) => file.path),
  };
};
