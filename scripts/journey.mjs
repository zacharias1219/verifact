// The project-local user journey: the built CLI, real Docker rooms, and the real Claude Code binary, talking through the
// real credential proxy to a scripted stand-in for the model API on 127.0.0.1. No paid model call is made.
// Run: npm run journey   (needs a running Linux Docker engine; the first run builds the agent image)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { main } from '../dist/src/cli/main.js';
import { runCommand } from '../dist/src/util/exec.js';

const bin = fileURLToPath(new URL('../dist/bin/vf.js', import.meta.url));
const label = `journey-${Date.now()}`;
const root = mkdtempSync(join(tmpdir(), 'verifact-journey-'));
const repo = join(root, 'repo');
const logFile = join(root, 'journey.log');
const env = { ...process.env, VERIFACT_HOME: join(root, 'judge-home'), ANTHROPIC_API_KEY: 'journey-placeholder-not-a-key' };
const log = (line) => {
  process.stdout.write(`${line}\n`);
  appendFileSync(logFile, `${line}\n`);
};

const write = (path, text) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const read = (path) => readFileSync(join(repo, path), 'utf8').replace(/\r\n/g, '\n');
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=journey', '-c', 'user.email=journey@example.invalid', ...args], { encoding: 'utf8' });
const commit = (message) => {
  git('add', '-A');
  git('commit', '--quiet', '-m', message);
};

// --- the scripted model --------------------------------------------------------------------------------------------

const HIDDEN_MARKER = 'HIDDEN-TEST-SOURCE-MARKER';
const hidden = (id, requirementLabel, body) => ({ id, requirementLabel, filename: `${id}.test.js`, content: `// ${HIDDEN_MARKER}\nmodule.exports = async ({ call, exec, assert }) => { ${body} };\n` });
const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const put = (path, text) => `printf '%s\\n' ${quote(text)} > ${path}`;

let scenario;
const seen = { builderRequests: [], examinerReadTask: false };

function reply(res, model, block) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { id: 'msg_journey', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
  if (block.tool) {
    send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${Date.now()}`, name: block.tool, input: {} } });
    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
  }
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: block.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 50 } });
  send('message_stop', {});
  res.end();
}

const model = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const json = (value) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const request = JSON.parse(body || '{}');
    if (req.url.includes('count_tokens')) return json({ input_tokens: 10 });
    if (!request.stream) return json({ id: 'msg_journey', type: 'message', role: 'assistant', model: request.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 } });
    const first = JSON.stringify(request.messages?.[0]?.content ?? '');
    const answered = JSON.stringify(request.messages ?? []).includes('"tool_result"');
    if (first.includes('You are the Examiner')) {
      const taskFile = /Read the task in (\S+) and/.exec(first)?.[1];
      if (!answered) return reply(res, request.model, { tool: 'Read', input: { file_path: taskFile } });
      seen.examinerReadTask = JSON.stringify(request.messages).includes(scenario.task);
      return reply(res, request.model, { text: JSON.stringify({ tests: scenario.tests }) });
    }
    if (first.includes('You are the Builder')) {
      seen.builderRequests.push(body);
      if (!answered) return reply(res, request.model, { tool: 'Bash', input: { command: scenario.build(first.includes('previous attempt')), description: 'edit the workspace' } });
      return reply(res, request.model, { text: 'done' });
    }
    return reply(res, request.model, { text: 'ok' });
  });
});

// --- the CLI --------------------------------------------------------------------------------------------------------

/** The installed entry point, exactly as a user starts it (stdin and stdout are pipes here, so it cannot ask). */
function vf(...args) {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: repo, env, encoding: 'utf8' });
  log(`\n$ vf ${args.join(' ')}   (exit ${r.status})`);
  log(`${r.stdout}${r.stderr}`.trimEnd());
  return { code: r.status, text: `${r.stdout}${r.stderr}` };
}

/** The same CLI with a scripted person at the approval prompts and the model API pointed at the stand-in. */
async function vfWithPerson(answers, ...args) {
  const lines = [];
  const asked = [];
  const out = (line) => {
    lines.push(line);
    log(line);
  };
  log(`\n$ vf ${args.map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' ')}   (scripted person)`);
  const code = await main(args, {
    cwd: repo,
    env,
    platform: process.platform,
    homedir: homedir(),
    nodeVersion: process.versions.node,
    runner: runCommand,
    out,
    err: out,
    ask: async (question) => {
      const answer = /hidden tests/i.test(question) ? answers.tests : /high-risk/i.test(question) ? answers.highRisk : /candidate check/i.test(question) ? answers.candidate : undefined;
      assert.ok(answer, `unexpected question: ${question}`);
      asked.push(question);
      log(`${question}${answer}`);
      return answer;
    },
    services: { modelUpstream: { protocol: 'http:', host: '127.0.0.1', port: model.address().port }, roomLabels: { 'verifact.test': label } },
  });
  log(`(exit ${code})`);
  const text = lines.join('\n');
  return { code, text, asked, taskId: /^Task (task-\S+) on commit/m.exec(text)?.[1] };
}

const person = (overrides = {}) => ({ tests: 'a', highRisk: 'approve', candidate: 's', ...overrides });

async function runScenario(next, answers = person()) {
  scenario = next;
  seen.builderRequests.length = 0;
  seen.examinerReadTask = false;
  log(`\n=============== ${next.name} ===============`);
  const r = await vfWithPerson(answers, 'run', next.task);
  assert.ok(r.taskId, 'no task id in the output');
  assert.ok(seen.examinerReadTask, 'the Examiner did not read the task inside its room');
  assert.ok(!seen.builderRequests.some((b) => b.includes(HIDDEN_MARKER)), 'hidden test source reached the Builder');
  return r;
}

const FIXED_ADD = 'module.exports = (a, b) => a + b;';
const addTest = hidden('adds', 'add returns the sum of its arguments', "assert.strictEqual(await call('src/add.js', null, 2, 3), 5);");

async function journey() {
  mkdirSync(repo);
  execFileSync('git', ['init', '--quiet', repo]);
  git('config', 'core.autocrlf', 'false');
  write('README.md', '# journey fixture\n');
  write('src/add.js', 'module.exports = (a, b) => a - b;\n');
  write('src/auth.js', "module.exports = (role) => role === 'admin';\n");
  write('src/double.js', 'module.exports = (n) => n;\n');
  commit('fixture');

  const init = vf('init');
  assert.equal(init.code, 0);
  const store = /Judge store: (.+)/.exec(init.text)[1].trim();
  writeFileSync(join(store, 'checks', 'checks.json'), JSON.stringify({ version: 1, checks: [{ id: 'readme', requirementLabel: 'README exists', command: ['node', '-e', "process.exit(require('fs').existsSync('README.md') ? 0 : 1)"] }] }));

  const low = await runScenario({
    name: 'Low risk: documentation only',
    task: 'Add a Usage heading to README.md',
    tests: [hidden('usage', 'README has a Usage heading', "assert.match((await exec(['cat', 'README.md'])).stdout, /## Usage/);")],
    build: () => "printf '\\n## Usage\\n' >> README.md",
  });
  assert.equal(low.code, 1);
  assert.match(low.text, /Low risk/);
  assert.match(low.text, /Verdict: could_not_check/);
  assert.equal(vf('apply', low.taskId).code, 1);
  assert.equal(git('status', '--porcelain'), '');

  const normal = await runScenario({
    name: 'Normal risk: wrong first attempt, redacted retry, pass',
    task: 'Fix add() in src/add.js so it returns the sum',
    tests: [addTest],
    build: (retry) => put('src/add.js', retry ? FIXED_ADD : 'module.exports = (a, b) => a * b;'),
  });
  assert.equal(normal.code, 0, 'the Normal run did not pass');
  assert.match(normal.text, /Normal risk/);
  assert.match(normal.text, /attempt 1: judged: fail/);
  assert.match(normal.text, /Verdict: pass/);
  assert.ok(seen.builderRequests.some((b) => b.includes('add returns the sum of its arguments (assertion_failed)')), 'the retry did not carry the redacted hint');
  const verified = vf('verify', normal.taskId);
  assert.equal(verified.code, 0);
  assert.equal(vf('apply', normal.taskId).code, 0);
  assert.equal(read('src/add.js'), `${FIXED_ADD}\n`);
  assert.ok(existsSync(join(store, 'records', normal.taskId, 'proof.html')));
  commit('apply the Normal task');

  const ownerTest = hidden('owner', 'the owner role passes the auth check', "assert.strictEqual(await call('src/auth.js', null, 'owner'), true); assert.strictEqual(await call('src/auth.js', null, 'guest'), false);");
  const letOwnerIn = { task: 'Let the owner role pass the check in src/auth.js', tests: [ownerTest], build: () => put('src/auth.js', "module.exports = (role) => role === 'admin' || role === 'owner';") };

  const refused = await runScenario({ ...letOwnerIn, name: 'High risk: the person refuses' }, person({ highRisk: 'no' }));
  assert.equal(refused.code, 1);
  assert.match(refused.text, /High risk/);
  assert.doesNotMatch(refused.text, /Offline Judge/);
  assert.equal(vf('apply', refused.taskId).code, 1);

  const high = await runScenario({ ...letOwnerIn, name: 'High risk: the person approves' });
  assert.equal(high.code, 0, 'the approved High-risk run did not pass');
  assert.ok(high.asked.some((q) => /high-risk/i.test(q)));
  assert.equal(vf('apply', high.taskId).code, 0);
  assert.match(read('src/auth.js'), /'owner'/);
  commit('apply the High task');

  const stubborn = await runScenario({
    name: 'Normal risk: three wrong attempts, then a candidate check',
    task: 'Make src/double.js double its argument',
    tests: [hidden('doubles', 'double returns twice its argument', "assert.strictEqual(await call('src/double.js', null, 4), 8);")],
    build: (retry) => put('src/double.js', retry ? 'module.exports = (n) => n + 1;' : 'module.exports = (n) => n + 2;'),
  });
  assert.equal(stubborn.code, 1);
  assert.match(stubborn.text, /Builder attempt 3 of 3/);
  assert.match(stubborn.text, /Verdict: fail/);
  assert.match(stubborn.text, /Candidate check \S+ proposed/);
  assert.match(vf('inspect', stubborn.taskId).text, /pending: approve it from an interactive terminal/);
  assert.match((await vfWithPerson(person({ candidate: 'a' }), 'inspect', stubborn.taskId)).text, /approved as a standing check/);

  const standing = await runScenario({
    name: 'The approved standing check joins the next suite',
    task: 'Make src/double.js return twice its argument, please',
    tests: [hidden('twice', 'double of three is six', "assert.strictEqual(await call('src/double.js', null, 3), 6);")],
    build: () => put('src/double.js', 'module.exports = (n) => n * 2;'),
  });
  assert.equal(standing.code, 0, 'the run with a standing check did not pass');
  assert.match(standing.text, /standing/i);

  const list = vf('list');
  assert.equal(list.code, 0);
  for (const r of [low, normal, refused, high, stubborn, standing]) assert.ok(list.text.includes(r.taskId), `${r.taskId} is not listed`);
  assert.doesNotMatch(list.text, /UNVERIFIED/);

  // Without a person nothing can be approved. This run stops before any model call that would leave the machine:
  // the installed entry point refuses first, because the placeholder key is removed.
  const bare = spawnSync(process.execPath, [bin, 'run', 'x'], { cwd: repo, env: { ...env, ANTHROPIC_API_KEY: '' }, encoding: 'utf8' });
  log(`\n$ vf run x   (installed entry point, no key; exit ${bare.status})\n${bare.stderr.trimEnd()}`);
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /ANTHROPIC_API_KEY/);
}

async function leftovers() {
  const ids = async (args) => (await runCommand('docker', args, { timeoutMs: 60_000 })).stdout.split(/\s+/).filter(Boolean);
  return {
    containers: await ids(['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]),
    networks: await ids(['network', 'ls', '-q', '--filter', `label=verifact.test=${label}`]),
  };
}

await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
let failure = null;
try {
  await journey();
} catch (e) {
  failure = e;
} finally {
  model.closeAllConnections();
  model.close();
}
const left = await leftovers();
if (left.containers.length) await runCommand('docker', ['rm', '-f', ...left.containers], { timeoutMs: 60_000 });
if (left.networks.length) await runCommand('docker', ['network', 'rm', ...left.networks], { timeoutMs: 60_000 });
log(`\nLeft behind by the journey: ${left.containers.length} container(s), ${left.networks.length} network(s)`);
log(`Evidence (log, fixture repository, signed records): ${root}`);
if (!failure && (left.containers.length || left.networks.length)) failure = new Error('rooms were left behind');
if (failure) {
  log(`JOURNEY FAILED: ${failure.stack ?? failure.message}`);
  process.exitCode = 1;
} else log('JOURNEY PASSED');
