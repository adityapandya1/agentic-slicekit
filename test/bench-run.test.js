// P9/S-66 (REQ-6.1, REQ-6.3, REQ-6.5, REQ-6.9, REQ-6.10, D-112, D-114, D-124, D-125):
// `slicekit bench run --models <id,…> [--yes]` runs each confirmed task of
// `<docsRoot>/benchmark/tasks.json` with each model, `bench.trials` times (3 when unset), each trial
// as one `claude -p --model <id> --output-format json` in a new folder under the system's temporary
// folder that holds a copy of the task's files, no `.git` and no file of the reference answer.
// `SLICEKIT_CLAUDE` names the program run in place of `claude`.
//
// No test calls the real `claude` or the network: each writes a stand-in for `claude` (below) into
// its own temporary folder and names it in SLICEKIT_CLAUDE. The stand-in answers `--version`, and a
// `-p` run with the JSON Claude Code prints, reporting the full model ID an alias resolves to under
// `modelUsage`; a model it does not know fails the run with exit 1. Every call is appended to a log
// as one JSON line: { argv, cwd, files } where files lists the cwd's files, `.git` included.
// A probe of a model, if the runner makes one, is a `-p` run in a folder holding none of the
// task's files; these tests tell a trial by the task's files in its folder.
//
// The run file, `<docsRoot>/benchmark/runs/<name>.json`, as these tests read it:
//   { claudeVersion: <the output of claude --version>,
//     trials: [{ task, agent, model: <full model ID>, trial: <1..n>, durationMs, tokens, costUsd, turns, exitCode }],
//     notRun: [{ task, agent, model, trial }] }
// `bench.cap` in .slicekit/config.json is the spending cap in US dollars; `bench.trials` the count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runCli } from './helpers/run-cli.js';

const SONNET = 'claude-sonnet-4-5-20250929';
const OPUS = 'claude-opus-4-1-20250805';
const VERSION = '2.0.99 (Claude Code)';
const COST = 0.5;
const DEV_TASK = 'P1-S-01-developer';
const TASKS_JSON = 'docs/benchmark/tasks.json';
const RUNS_DIR = 'docs/benchmark/runs';
const KEY = 'sk-ant-api03-standin-secret-7f3a9c1e5b2d4086';

// The stand-in for `claude`, run by node. It knows two aliases and their full IDs.
const STANDIN = `
const fs = require('node:fs');
const path = require('node:path');
const LOG = process.argv[2];
const argv = process.argv.slice(3);
function list(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name;
    out.push(r);
    if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') out.push(...list(path.join(dir, e.name), r));
  }
  return out;
}
fs.appendFileSync(LOG, JSON.stringify({ argv, cwd: process.cwd(), files: list(process.cwd()) }) + '\\n');
if (argv.includes('--version')) {
  process.stdout.write(${JSON.stringify(VERSION)} + '\\n');
  process.exit(0);
}
const MODELS = { sonnet: ${JSON.stringify(SONNET)}, opus: ${JSON.stringify(OPUS)}, [${JSON.stringify(SONNET)}]: ${JSON.stringify(SONNET)}, [${JSON.stringify(OPUS)}]: ${JSON.stringify(OPUS)} };
const at = argv.indexOf('--model');
const given = at >= 0 ? argv[at + 1] : 'sonnet';
const full = MODELS[given];
if (!full) {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'model not found: ' + given, num_turns: 0, duration_ms: 10, total_cost_usd: 0 }) + '\\n');
  process.stderr.write('API Error: 404 model not found: ' + given + '\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: 'done',
  duration_ms: 1234, duration_api_ms: 1000, num_turns: 4, session_id: 'standin',
  total_cost_usd: ${COST},
  usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  modelUsage: { [full]: { inputTokens: 100, outputTokens: 200, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: ${COST} } },
}) + '\\n');
`;

// Writes the stand-in and its launcher under dir: a .cmd on Windows (as npm installs `claude`
// there), a shell script elsewhere. Returns { program, log }.
function standIn(dir) {
  const script = path.join(dir, 'claude-standin.cjs');
  const log = path.join(dir, 'claude-calls.jsonl');
  fs.writeFileSync(script, STANDIN);
  fs.writeFileSync(log, '');
  if (process.platform === 'win32') {
    const program = path.join(dir, 'claude.cmd');
    fs.writeFileSync(program, `@"${process.execPath}" "${script}" "${log}" %*\r\n`);
    return { program, log };
  }
  const program = path.join(dir, 'claude');
  fs.writeFileSync(program, `#!/bin/sh\nexec "${process.execPath}" "${script}" "${log}" "$@"\n`, { mode: 0o755 });
  return { program, log };
}

const calls = (log) =>
  fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const runs = (log) => calls(log).filter((c) => c.argv.includes('-p'));
const trialRuns = (log) => runs(log).filter((c) => c.files.includes('test/greet.test.js'));

const git = (root, args) =>
  execFileSync('git', ['-c', 'core.hooksPath=.no-hooks', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function readJson(root, rel) {
  return JSON.parse(fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8'));
}
function writeJson(root, rel, value) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// A backend project slicekit init has rendered, with the built-in pack's developer task confirmed
// in tasks.json and `bench` set in its config as given, committed. Its temporary folder, set as
// TMP, TEMP and TMPDIR for the run, holds the stand-in. Returns { root, tmp, env, log }.
function project({ bench, models } = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-bench-run-')));
  const root = path.join(base, 'repo');
  const tmp = path.join(base, 'tmp');
  const tools = path.join(base, 'tools');
  for (const d of [root, tmp, tools]) fs.mkdirSync(d);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  git(root, ['config', 'user.name', 'Slicekit Test']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  const init = runCli(['init', '--shape', 'backend', '--name', 'demo'], { cwd: root });
  assert.equal(init.code, 0, init.stderr);
  const pick = runCli(['bench', 'pick', '--confirm'], { cwd: root });
  assert.equal(pick.code, 0, pick.stderr);
  const tasks = readJson(root, TASKS_JSON);
  tasks.tasks = tasks.tasks.filter((t) => t.id === DEV_TASK);
  assert.equal(tasks.tasks.length, 1, 'the built-in pack has the developer task');
  writeJson(root, TASKS_JSON, tasks);
  const cfg = readJson(root, '.slicekit/config.json');
  if (bench !== undefined) cfg.bench = bench;
  if (models !== undefined) cfg.models = models;
  writeJson(root, '.slicekit/config.json', cfg);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'chore: init and confirmed tasks']);

  const { program, log } = standIn(tools);
  const env = { ...process.env, SLICEKIT_CLAUDE: program, TMP: tmp, TEMP: tmp, TMPDIR: tmp };
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'ANTHROPIC_API_KEY') delete env[k];
  return { root, tmp, env, log };
}

const bench = (p, args, extraEnv = {}) => runCli(['bench', 'run', ...args], { cwd: p.root, env: { ...p.env, ...extraEnv } });
const said = (r) => `${r.stdout}\n${r.stderr}`;

function runFiles(root) {
  const dir = path.join(root, ...RUNS_DIR.split('/'));
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
}
function onlyRunFile(root) {
  const files = runFiles(root);
  assert.equal(files.length, 1, `one run file under ${RUNS_DIR}: ${files.join(', ')}`);
  return readJson(root, `${RUNS_DIR}/${files[0]}`);
}

// Every file under dir but .git, as { <path>: <sha256 of its bytes> }.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full).split(path.sep).join('/')] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

// Every file under dir, .git included, with its text.
function allFiles(dir) {
  const out = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out;
}

const within = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

test('a trial runs in a folder with no git entry and records the full model id and the Claude Code version', () => {
  const p = project({ bench: { cap: 100, trials: 1 } });
  const r = bench(p, ['--models', 'sonnet', '--yes']);
  assert.equal(r.code, 0, said(r));

  const trials = trialRuns(p.log);
  assert.equal(trials.length, 1, 'one trial ran');
  const t = trials[0];
  assert.ok(t.argv.includes('--output-format') && t.argv[t.argv.indexOf('--output-format') + 1] === 'json', t.argv.join(' '));
  assert.ok(t.argv.includes('--model'), t.argv.join(' '));
  for (const c of runs(p.log)) assert.ok(!c.files.includes('.git'), `a .git entry in ${c.cwd}`);
  assert.ok(!t.files.includes('src/greet.js'), 'the reference answer is not in the trial folder');
  assert.ok(t.files.includes('test/greet.test.js'), 'the task files are in the trial folder');
  assert.ok(within(t.cwd, p.tmp), `${t.cwd} is under the temporary folder`);
  assert.ok(!within(t.cwd, p.root), 'the trial folder is not in the project');

  const record = onlyRunFile(p.root);
  assert.equal(String(record.claudeVersion).trim(), VERSION);
  assert.equal(record.trials.length, 1);
  const trial = record.trials[0];
  assert.equal(trial.model, SONNET, 'the full model id, not the alias');
  assert.equal(trial.task, DEV_TASK);
  assert.equal(trial.agent, 'developer');
  assert.equal(trial.costUsd, COST);
  assert.equal(trial.turns, 4);
  assert.equal(trial.durationMs, 1234);
  assert.equal(trial.exitCode, 0);
  assert.deepEqual(record.notRun, []);
});

test('each task runs three times per model when no count is set', () => {
  const p = project({ bench: { cap: 100 } });
  const r = bench(p, ['--models', 'sonnet,opus', '--yes']);
  assert.equal(r.code, 0, said(r));

  const record = onlyRunFile(p.root);
  const per = (model) => record.trials.filter((t) => t.task === DEV_TASK && t.model === model);
  assert.equal(per(SONNET).length, 3, 'sonnet ran the task three times');
  assert.equal(per(OPUS).length, 3, 'opus ran the task three times');
  assert.deepEqual(per(SONNET).map((t) => t.trial).sort(), [1, 2, 3]);
  assert.equal(trialRuns(p.log).length, 6, 'six trial runs of claude');
  const folders = new Set(trialRuns(p.log).map((c) => c.cwd));
  assert.equal(folders.size, 6, 'each trial ran in its own new folder');
});

test('with no cap set a run is refused naming the setting', () => {
  const p = project();
  const r = bench(p, ['--models', 'sonnet', '--yes']);
  assert.notEqual(r.code, 0, said(r));
  assert.match(said(r), /bench\.cap/);
  assert.equal(runs(p.log).length, 0, 'no claude -p run started');
  assert.deepEqual(runFiles(p.root), [], 'no run file written');
});

test('a run prints its estimate and starts no trial until the person goes on', () => {
  // No earlier run file: the run says it has no estimate, and starts nothing without --yes.
  const fresh = project({ bench: { cap: 100 } });
  const none = bench(fresh, ['--models', 'sonnet']);
  assert.match(said(none), /estimate/i);
  assert.match(said(none), /--yes/);
  assert.equal(runs(fresh.log).length, 0, 'no claude -p run started');

  // Earlier runs: the estimate comes from the developer agent's earlier trials only.
  const p = project({ bench: { cap: 100 } });
  const earlier = (agent, cost) => ({
    claudeVersion: VERSION,
    trials: [1, 2].map((trial) => ({ task: `P1-S-01-${agent}`, agent, model: SONNET, trial, durationMs: 1000, tokens: 300, costUsd: cost, turns: 3, exitCode: 0 })),
    notRun: [],
  });
  writeJson(p.root, `${RUNS_DIR}/2026-11-01T00-00-00Z.json`, earlier('developer', 0.5));
  writeJson(p.root, `${RUNS_DIR}/2026-11-02T00-00-00Z.json`, earlier('reviewer', 10));
  git(p.root, ['add', '-A']);
  git(p.root, ['commit', '-q', '-m', 'chore: earlier runs']);

  const r = bench(p, ['--models', 'sonnet']);
  const out = said(r);
  // 1 task x 1 model x 3 trials at the developer's 0.50 a trial.
  assert.match(out, /1\.50?\b/, `the estimate 1.50 in: ${out}`);
  assert.match(out, /\b100(\.00?)?\b/, `the cap 100 in: ${out}`);
  assert.match(out, /--yes/);
  assert.equal(runs(p.log).length, 0, 'no claude -p run started');
  assert.equal(runFiles(p.root).length, 2, 'no run file written');
});

test('a run stops at the cap and lists the trials not run', () => {
  const p = project({ bench: { cap: 1 } });
  const r = bench(p, ['--models', 'sonnet', '--yes']);
  const out = said(r);
  assert.match(out, /\b1(\.00?)?\b/, `the cap in: ${out}`);

  const record = onlyRunFile(p.root);
  assert.ok(record.trials.length >= 1, 'a trial ran before the cap');
  assert.ok(record.notRun.length >= 1, 'the trials past the cap are listed');
  assert.equal(record.trials.length + record.notRun.length, 3, 'every planned trial is run or listed');
  for (const n of record.notRun) {
    assert.equal(n.task, DEV_TASK);
    assert.equal(n.agent, 'developer');
    assert.ok(n.model === SONNET || n.model === 'sonnet', n.model);
  }
  // No trial started once spend had reached the cap.
  const before = record.trials.slice(0, -1).reduce((s, t) => s + t.costUsd, 0);
  assert.ok(before < 1, `spend before the last trial, ${before}, was under the cap`);
  assert.equal(trialRuns(p.log).length, record.trials.length);
});

test('no file the run wrote holds the API key', () => {
  const p = project({ bench: { cap: 100, trials: 2 } });
  const r = bench(p, ['--models', 'sonnet,opus', '--yes'], { ANTHROPIC_API_KEY: KEY });
  assert.equal(r.code, 0, said(r));
  assert.ok(!said(r).includes(KEY), 'the key is not printed');
  for (const c of calls(p.log)) assert.ok(!c.argv.some((a) => a.includes(KEY)), 'no key on the command line');

  const files = [...allFiles(p.root), ...allFiles(p.tmp)];
  assert.ok(files.some((f) => f.includes(path.join('benchmark', 'runs'))), 'the run file is among the files scanned');
  for (const f of files) {
    assert.ok(!fs.readFileSync(f).includes(Buffer.from(KEY)), `${f} holds the key`);
  }
});

test('a model Claude Code cannot run is refused and named', () => {
  const p = project({ bench: { cap: 100 } });
  const r = bench(p, ['--models', 'sonnet,gpt-4o', '--yes']);
  assert.notEqual(r.code, 0, said(r));
  assert.match(said(r), /gpt-4o/);
  assert.equal(trialRuns(p.log).length, 0, 'no trial started');
  for (const f of runFiles(p.root)) {
    const record = readJson(p.root, `${RUNS_DIR}/${f}`);
    assert.deepEqual(record.trials ?? [], [], 'no trial recorded');
  }
});

test('a run writes only its run file and changes no agent file or models entry', () => {
  const models = { developer: SONNET };
  const p = project({ bench: { cap: 100, trials: 1 }, models });
  const before = snapshot(p.root);
  const r = bench(p, ['--models', 'opus', '--yes']);
  assert.equal(r.code, 0, said(r));
  const after = snapshot(p.root);

  const added = Object.keys(after).filter((f) => !(f in before));
  const changed = Object.keys(before).filter((f) => f in after && after[f] !== before[f]);
  const removed = Object.keys(before).filter((f) => !(f in after));
  // P9/S-68 (REQ-6.1, REQ-6.6): the run writes its run file and regenerates the report, and no
  // other file.
  const REPORT = 'docs/benchmark/report.md';
  assert.equal(added.length, 2, `the run file and the report added: ${added.join(', ')}`);
  assert.ok(added.includes(REPORT), `the report ${REPORT} is written: ${added.join(', ')}`);
  const runFile = added.filter((f) => f !== REPORT);
  assert.equal(runFile.length, 1, `one run file added: ${added.join(', ')}`);
  assert.match(runFile[0], new RegExp(`^${RUNS_DIR}/[^/]+\\.json$`));
  assert.deepEqual(changed, [], 'no file changed');
  assert.deepEqual(removed, [], 'no file removed');
  assert.deepEqual(readJson(p.root, '.slicekit/config.json').models, models);

  for (const c of runs(p.log)) {
    assert.ok(within(c.cwd, p.tmp), `${c.cwd} is under the temporary folder`);
  }
});

// Review r1, H-1 and H-2. A wrapper around the stand-in, written beside it: with STANDIN_SEEN set,
// each `-p` run first appends to that file the run files under STANDIN_RUNS and the trials each
// holds; with STANDIN_HANG set, a trial run (a folder holding test/greet.test.js) starts a child
// that writes its pid to STANDIN_HANG and never exits, and never exits itself. Else it runs the
// stand-in. The frozen tests above keep the plain stand-in.
const WRAPPER = `
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const argv = process.argv.slice(3);
if (argv.includes('-p') && process.env.STANDIN_SEEN) {
  const dir = process.env.STANDIN_RUNS;
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
  const trials = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).trials.length);
  fs.appendFileSync(process.env.STANDIN_SEEN, JSON.stringify({ files, trials }) + '\\n');
}
if (argv.includes('-p') && process.env.STANDIN_HANG && fs.existsSync('test/greet.test.js')) {
  const child = spawn(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);', process.env.STANDIN_HANG], { stdio: 'inherit' });
  child.unref();
  setInterval(() => {}, 1000);
} else {
  require(path.join(__dirname, 'claude-standin.cjs'));
}
`;

// project(), with SLICEKIT_CLAUDE naming the wrapper, and the config and tasks.json changed by
// edit(cfg, tasks) when given.
function projectWrapped(opts, edit) {
  const p = project(opts);
  const tools = path.dirname(p.log);
  const script = path.join(tools, 'claude-wrapper.cjs');
  fs.writeFileSync(script, WRAPPER);
  let program;
  if (process.platform === 'win32') {
    program = path.join(tools, 'claude-wrapped.cmd');
    fs.writeFileSync(program, `@"${process.execPath}" "${script}" "${p.log}" %*\r\n`);
  } else {
    program = path.join(tools, 'claude-wrapped');
    fs.writeFileSync(program, `#!/bin/sh\nexec "${process.execPath}" "${script}" "${p.log}" "$@"\n`, { mode: 0o755 });
  }
  if (edit) {
    const cfg = readJson(p.root, '.slicekit/config.json');
    const tasks = readJson(p.root, TASKS_JSON);
    edit(cfg, tasks);
    writeJson(p.root, '.slicekit/config.json', cfg);
    writeJson(p.root, TASKS_JSON, tasks);
  }
  return { ...p, env: { ...p.env, SLICEKIT_CLAUDE: program }, tools };
}

const after = (argv, flag) => argv.slice(argv.indexOf(flag) + 1);

test('a developer trial runs with acceptEdits and the test command rule and a reviewer trial with only the read tools', () => {
  const TEST_COMMAND = 'node --test test/';
  const p = projectWrapped({ bench: { cap: 100, trials: 1 } }, (cfg) => {
    cfg.commands.test = TEST_COMMAND;
  });
  // The pack's developer and reviewer tasks.
  const pick = runCli(['bench', 'pick', '--confirm'], { cwd: p.root, env: p.env });
  assert.equal(pick.code, 0, pick.stderr);
  const tasks = readJson(p.root, TASKS_JSON);
  tasks.tasks = tasks.tasks.filter((t) => ['developer', 'reviewer'].includes(t.agent));
  assert.equal(tasks.tasks.length, 2, 'the pack has a developer and a reviewer task');
  writeJson(p.root, TASKS_JSON, tasks);

  const r = bench(p, ['--models', 'sonnet', '--yes']);
  assert.equal(r.code, 0, said(r));
  const trials = trialRuns(p.log);
  // The developer's folder holds no reference answer; the reviewer's holds the change it judges.
  const dev = trials.filter((c) => !c.files.includes('src/greet.js'));
  const rev = trials.filter((c) => c.files.includes('src/greet.js'));
  assert.equal(dev.length, 1, 'one developer trial');
  assert.equal(rev.length, 1, 'one reviewer trial');

  for (const t of trials) {
    assert.equal(after(t.argv, '--permission-mode')[0], 'acceptEdits', t.argv.join(' '));
    assert.ok(!t.argv.some((a) => /dangerously-skip-permissions|bypassPermissions/.test(a)), t.argv.join(' '));
  }
  assert.deepEqual(after(dev[0].argv, '--allowedTools'), ['Read', 'Grep', 'Glob', 'Edit', 'Write', `Bash(${TEST_COMMAND}:*)`]);
  assert.deepEqual(after(rev[0].argv, '--allowedTools'), ['Read', 'Grep', 'Glob']);

  // The model check keeps no tools.
  const probes = runs(p.log).filter((c) => !c.files.includes('test/greet.test.js'));
  assert.ok(probes.length >= 1, 'a model check ran');
  for (const c of probes) assert.ok(!c.argv.includes('--allowedTools') && !c.argv.includes('--permission-mode'), c.argv.join(' '));
});

test('a trial run past the timeout is killed with its process tree and recorded with timedOut', { timeout: 240000 }, () => {
  const p = projectWrapped({ bench: { cap: 100, trials: 1, timeout: 1 } });
  const pidFile = path.join(p.tools, 'hung.pid');
  const started = Date.now();
  const r = bench(p, ['--models', 'sonnet', '--yes'], { STANDIN_HANG: pidFile });
  assert.equal(r.code, 0, said(r));
  assert.ok(Date.now() - started >= 60 * 1000, 'the run waited the 1 minute timeout');

  const record = onlyRunFile(p.root);
  assert.equal(record.trials.length, 1);
  const trial = record.trials[0];
  assert.equal(trial.timedOut, true);
  assert.equal(trial.isError, true, 'recorded as a failed trial');

  // The hung run's child was killed with it.
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0, 'the child wrote its pid');
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  if (alive) process.kill(pid);
  assert.equal(alive, false, `the hung run's child ${pid} is not running`);
});

test('the run file is on disk after the first trial', () => {
  const p = projectWrapped({ bench: { cap: 100, trials: 2 } });
  const seen = path.join(p.tools, 'seen.jsonl');
  const r = bench(p, ['--models', 'sonnet', '--yes'], { STANDIN_SEEN: seen, STANDIN_RUNS: path.join(p.root, ...RUNS_DIR.split('/')) });
  assert.equal(r.code, 0, said(r));
  const lines = fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // The model check, then the two trials: the second trial starts with the run file holding the first.
  assert.equal(lines.length, 3, JSON.stringify(lines));
  assert.deepEqual(lines[1].files, [], 'no run file before the first trial');
  assert.equal(lines[2].files.length, 1, 'the run file exists after the first trial');
  assert.deepEqual(lines[2].trials, [1], 'it holds the first trial');
  assert.equal(onlyRunFile(p.root).trials.length, 2);
});

// Review r3, H-3: a trial killed at bench.timeout has an unknown cost, so the run starts no trial
// after it and lists the rest under notRun.
test('a timed-out trial stops the run and lists the remaining trials as not run', { timeout: 240000 }, () => {
  const p = projectWrapped({ bench: { cap: 100, trials: 3, timeout: 1 } });
  const pidFile = path.join(p.tools, 'hung.pid');
  const seen = path.join(p.tools, 'seen.jsonl');
  const r = bench(p, ['--models', 'sonnet', '--yes'], { STANDIN_HANG: pidFile, STANDIN_SEEN: seen, STANDIN_RUNS: path.join(p.root, ...RUNS_DIR.split('/')) });
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
  assert.equal(r.code, 0, said(r));
  assert.match(r.stdout, /timed out/, r.stdout);
  assert.match(r.stdout, /cost is unknown/, r.stdout);

  const record = onlyRunFile(p.root);
  assert.equal(record.trials.length, 1, 'no trial started after the timed-out one');
  assert.equal(record.trials[0].timedOut, true);
  assert.equal(record.trials[0].costUsd, null, 'the cost of the timed-out trial is not recorded as 0');
  assert.deepEqual(record.notRun.map((n) => n.trial), [2, 3]);
  // The model check and the one trial: no -p run started after the timed-out trial.
  assert.equal(fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean).length, 2);
});

// Review r3, H-3: the estimate averages only trials whose cost is known.
test('the estimate leaves out a timed-out trial', () => {
  const p = project({ bench: { cap: 100 } });
  const t = (trial, extra) => ({ task: DEV_TASK, agent: 'developer', model: SONNET, trial, durationMs: 1000, tokens: 300, turns: 3, exitCode: 0, ...extra });
  writeJson(p.root, `${RUNS_DIR}/2026-11-01T00-00-00Z.json`, {
    claudeVersion: VERSION,
    trials: [t(1, { costUsd: 0.5 }), t(2, { costUsd: 0, timedOut: true, isError: true, exitCode: null }), t(3, { costUsd: null, timedOut: true, isError: true, exitCode: null })],
    notRun: [],
  });
  const r = bench(p, ['--models', 'sonnet']);
  // 3 trials at the one known 0.50 a trial; with the timed-out 0 averaged in it would read 0.75.
  assert.match(r.stdout, /estimate: \$1\.50, from 1 earlier trials/, r.stdout);
  assert.equal(runs(p.log).length, 0, 'no claude -p run started');
});

// A trial folder built from git history leaves out the project's .claude/ folder, so no project
// hook, setting, agent or command runs in a trial.
test('a trial folder holds no .claude entry', () => {
  const p = project({ bench: { cap: 100, trials: 1 } });
  assert.ok(fs.existsSync(path.join(p.root, '.claude', 'settings.json')), 'the project has .claude/settings.json');
  fs.mkdirSync(path.join(p.root, 'test'), { recursive: true });
  fs.writeFileSync(path.join(p.root, 'test', 'greet.test.js'), "import { test } from 'node:test';\ntest('greets', () => {});\n");
  git(p.root, ['add', '-A']);
  git(p.root, ['commit', '-q', '-m', 'test: greet']);
  const at = git(p.root, ['rev-parse', 'HEAD']);
  const tasks = readJson(p.root, TASKS_JSON);
  const { pack: _, ...task } = tasks.tasks[0];
  tasks.tasks = [{ ...task, id: 'P1-S-02-developer', at, reference: null }];
  writeJson(p.root, TASKS_JSON, tasks);

  const r = bench(p, ['--models', 'sonnet', '--yes']);
  assert.equal(r.code, 0, said(r));
  const trials = trialRuns(p.log);
  assert.equal(trials.length, 1, 'one trial ran');
  assert.ok(trials[0].files.includes('.slicekit/config.json'), 'the trial folder holds the project files');
  assert.ok(!trials[0].files.some((f) => f.split('/')[0].toLowerCase() === '.claude'), trials[0].files.join(', '));
});

// P9/S-67 (REQ-6.4): each trial's record in the run file holds its score, written before the
// trial's folder is removed.
test('a run with the stand-in writes a score into each trial of the run file', () => {
  const p = project({ bench: { cap: 100, trials: 2 } });
  const r = bench(p, ['--models', 'sonnet', '--yes']);
  assert.equal(r.code, 0, said(r));
  const record = onlyRunFile(p.root);
  assert.equal(record.trials.length, 2);
  for (const t of record.trials) {
    assert.equal(typeof t.score?.passed, 'boolean', JSON.stringify(t));
    assert.equal(t.score.durationMs, t.durationMs);
    assert.equal(t.score.tokens, t.tokens);
    assert.equal(t.score.costUsd, t.costUsd);
    assert.equal(t.score.turns, t.turns);
    // The stand-in writes no code, so the developer trial fails and says why.
    assert.equal(t.score.passed, false);
    assert.equal(typeof t.score.reason, 'string');
    assert.equal(t.result, undefined, 'the agent text is not kept in the run file');
  }
});

// Review r3, H-6: the pack's auditor task alone, in a project whose config is edited by edit(cfg).
function auditorProject(edit) {
  const p = projectWrapped({ bench: { cap: 100, trials: 1 } }, edit);
  const pick = runCli(['bench', 'pick', '--confirm'], { cwd: p.root, env: p.env });
  assert.equal(pick.code, 0, pick.stderr);
  const tasks = readJson(p.root, TASKS_JSON);
  tasks.tasks = tasks.tasks.filter((t) => t.agent === 'auditor');
  assert.equal(tasks.tasks.length, 1, 'the pack has an auditor task');
  writeJson(p.root, TASKS_JSON, tasks);
  return p;
}

// Review r3, H-6: an auditor may run `<cli> gaps add` through Bash and nothing else, not the
// project's test command.
test('an auditor trial runs with the gaps add rule as its only Bash rule', () => {
  const CLI = 'node tools/slicekit.js';
  const p = auditorProject((cfg) => {
    cfg.commands.test = 'node --test test/';
    cfg.cli = CLI;
  });
  const r = bench(p, ['--models', 'sonnet', '--yes']);
  assert.equal(r.code, 0, said(r));
  const trials = trialRuns(p.log);
  assert.equal(trials.length, 1, 'one auditor trial');
  const tools = after(trials[0].argv, '--allowedTools');
  assert.deepEqual(tools.filter((a) => a.startsWith('Bash')), [`Bash(${CLI} gaps add:*)`]);
  assert.deepEqual(tools, ['Read', 'Grep', 'Glob', `Bash(${CLI} gaps add:*)`]);
});

// Review r3, H-6: on Windows `claude` is a .cmd run through cmd.exe, which would change a double
// quote or a percent sign in the auditor's tool rule, so the run is refused before any trial.
test('on Windows a cli holding a double quote or a percent sign is refused before any trial', { skip: process.platform !== 'win32' && 'cmd.exe runs the claude .cmd only on Windows' }, () => {
  for (const cli of ['slicekit "x"', 'slicekit %PATH%']) {
    const p = auditorProject((cfg) => {
      cfg.commands.test = 'node --test test/';
      cfg.cli = cli;
    });
    const r = bench(p, ['--models', 'sonnet', '--yes']);
    assert.equal(r.code, 1, said(r));
    assert.match(r.stderr, /cmd\.exe/, said(r));
    assert.ok(r.stderr.includes(`Bash(${cli} gaps add:*)`), said(r));
    assert.equal(calls(p.log).length, 0, 'no claude run started, not even the version check');
    assert.deepEqual(runFiles(p.root), [], 'no run file written');
  }
});

// P9/S-69 (issue #246, REQ-6.8, D-112): a model check killed at bench.timeout prints no JSON, so
// what it spent is unknown. A wrapper around the stand-in, written beside it: a model-check run (a
// `-p` run in a folder holding none of the task's files) of the model STANDIN_HANG_MODEL names never
// exits; else it runs the stand-in. The check of the other model, run first, costs COST.
const PROBE_HANG = `
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(3);
const at = argv.indexOf('--model');
const model = at >= 0 ? argv[at + 1] : null;
if (argv.includes('-p') && process.env.STANDIN_HANG_MODEL && model === process.env.STANDIN_HANG_MODEL && !fs.existsSync('test/greet.test.js')) {
  fs.appendFileSync(process.argv[2], JSON.stringify({ argv, cwd: process.cwd(), files: [] }) + '\\n');
  setInterval(() => {}, 1000);
} else {
  require(path.join(__dirname, 'claude-standin.cjs'));
}
`;

test('a model check killed at the timeout records an unknown cost and starts no trial', { timeout: 240000 }, () => {
  const p = project({ bench: { cap: 100, trials: 1, timeout: 1 } });
  const tools = path.dirname(p.log);
  const script = path.join(tools, 'claude-probe-hang.cjs');
  fs.writeFileSync(script, PROBE_HANG);
  let program;
  if (process.platform === 'win32') {
    program = path.join(tools, 'claude-probe-hang.cmd');
    fs.writeFileSync(program, `@"${process.execPath}" "${script}" "${p.log}" %*\r\n`);
  } else {
    program = path.join(tools, 'claude-probe-hang');
    fs.writeFileSync(program, `#!/bin/sh\nexec "${process.execPath}" "${script}" "${p.log}" "$@"\n`, { mode: 0o755 });
  }
  const started = Date.now();
  const r = bench(p, ['--models', 'opus,sonnet', '--yes'], { SLICEKIT_CLAUDE: program, STANDIN_HANG_MODEL: 'sonnet' });
  assert.ok(Date.now() - started >= 60 * 1000, 'the run waited the 1 minute timeout');
  assert.notEqual(r.code, 0, said(r));
  assert.match(said(r), /sonnet/, 'the timed-out model is named');
  assert.match(said(r), /timed out/, said(r));
  assert.match(said(r), /cost is unknown/, said(r));
  assert.equal(trialRuns(p.log).length, 0, 'no trial started');

  const record = onlyRunFile(p.root);
  assert.deepEqual(record.trials, [], 'no trial recorded');
  const probe = (given) => (record.probes ?? []).find((x) => x.given === given);
  assert.ok(probe('sonnet'), `the timed-out check is in probes: ${JSON.stringify(record.probes)}`);
  assert.ok('costUsd' in probe('sonnet'), 'the timed-out check records its cost');
  assert.equal(probe('sonnet').costUsd, null, 'the cost of the timed-out check is not recorded as 0');
  assert.equal(probe('opus').costUsd, COST);
  assert.equal(record.spentUsd, COST, 'the timed-out check adds nothing to the spend');
});
