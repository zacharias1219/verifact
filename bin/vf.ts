#!/usr/bin/env node
import { homedir } from 'node:os';
import { main } from '../src/cli/main.js';
import { terminalAsk } from '../src/util/ask.js';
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
  // Approvals need a person: piped or redirected input is never taken as an answer.
  ...(process.stdin.isTTY && process.stdout.isTTY ? { ask: terminalAsk(process.stdin, process.stdout) } : {}),
});
