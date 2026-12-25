#!/usr/bin/env node
// @ts-check

import { runCli } from "../src/cli.js";

process.exitCode = await runCli({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: process.env,
  write: (text) => process.stdout.write(text),
});
