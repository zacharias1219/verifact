#!/usr/bin/env node
import { homedir } from 'node:os';
import { main } from '../src/cli/main.js';
import { runCommand } from '../src/util/exec.js';

process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  platform: process.platform,
  homedir: homedir(),
  nodeVersion: process.versions.node,
  runner: runCommand,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
