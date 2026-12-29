---
title: Torn Intel CLI
description: Agent-optimized TypeScript CLI for Torn Intel coverage, stock, travel, and news data
---

The Torn Intel CLI exposes the public [Torn-Intel API](https://torn-intel.com/openapi.json) as an
[AXI](https://axi.md/) command-line tool. It emits conforming TOON on stdout,
validates command input before network calls, and supports non-interactive agent
workflows.

## Install

```bash
npm install
npm run build
npm install --global .
```

## Configure agent integrations

The setup command installs or repairs project-scoped session integrations for
GitHub Copilot, Claude Code, Codex, and OpenCode:

```bash
torn-intel setup
```

Choose one integration or write to the user configuration directory:

```bash
torn-intel setup --agent claude
torn-intel setup --agent codex --scope user
torn-intel setup --agent opencode
torn-intel setup --agent copilot
torn-intel setup --agent copilot --scope user
```

GitHub Copilot receives an installable Agent Skill:

* Project scope: `.github/skills/torn-intel/SKILL.md`
* User scope: `.copilot/skills/torn-intel/SKILL.md`

The command is idempotent. It does not install hooks or skills during normal CLI
use.

## Use the CLI

```bash
torn-intel
torn-intel stats
torn-intel registered 2353554
torn-intel news
torn-intel stock --in-stock --limit 10
torn-intel stock history --item 206 --country mex --hours 12
```

Set `TORN_INTEL_KEY` before using stock, history, travel-table, or other gated
endpoints. Run `torn-intel <command> --help` for complete command-specific
options.

## Develop

```bash
npm run typecheck
npm test
npm run verify
```

The verify script runs strict TypeScript checking and the compiled test suite.
