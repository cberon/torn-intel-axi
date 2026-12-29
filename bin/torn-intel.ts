#!/usr/bin/env node
import { VERSION } from "../src/version.js";

const argv = process.argv.slice(2);
if (argv.length === 1 && ["-v", "-V", "--version"].includes(argv[0] ?? "")) {
  console.log(VERSION);
} else {
  const { main } = await import("../src/cli.js");
  await main(argv);
}
