---
name: torn-intel
description: Query Torn Intel coverage, account registration, news, abroad stock, and travel tables with token-efficient TOON output.
---

# Torn Intel

Use the Torn Intel CLI for Torn City faction intelligence. Run commands without
interactive prompts. The CLI emits TOON to stdout and structured errors with
actionable help.

## Commands

Run the package without requiring a global install:

```bash
npm exec --yes --package torn-intel-cli -- torn-intel
npm exec --yes --package torn-intel-cli -- torn-intel stats
npm exec --yes --package torn-intel-cli -- torn-intel registered <playerId>
npm exec --yes --package torn-intel-cli -- torn-intel news --limit 25
npm exec --yes --package torn-intel-cli -- torn-intel stock --in-stock --limit 10
npm exec --yes --package torn-intel-cli -- torn-intel stock history --item <itemId> --country <code>
npm exec --yes --package torn-intel-cli -- torn-intel travel-table --country <code>
```

Set `TORN_INTEL_KEY` for stock, stock history, and travel-table commands. These
commands do not prompt for credentials.

## Discovery

Run `npm exec --yes --package torn-intel-cli -- torn-intel --help` for the
command index. Append a command and `--help` for flags, defaults, and examples:

```bash
npm exec --yes --package torn-intel-cli -- torn-intel <command> --help
```
