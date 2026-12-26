// P9/S-69 (REQ-6.8, REQ-6.9, C-7, D-112, D-117, D-120, D-121): `slicekit bench check [--model <id>]
// [--yes]` lists the models from Anthropic's models API (`GET /v1/models`, with the key from
// ANTHROPIC_API_KEY); each listed model with no row in <docsRoot>/benchmark/report.md is new. For a
// new model it runs the confirmed tasks with that model and with each agent's current model from
// the config's `models` map, through `bench run`'s runner and its cap, and regenerates the report.
// `--model <id>` names a model by hand, with or without a key. With `bench.schedule` set,
// `slicekit workflow --write` also writes .github/workflows/slicekit-bench.yml.
//
// No test calls the real models API, the real `claude` or the network.
// - SLICEKIT_MODELS_FIXTURE names a file read in place of the models API call. The file holds the
//   API's response: { "status": <HTTP status>, "body": <the response JSON> }. A status of 200 is a
//   listing, its body { data: [{ type: 'model', id, display_name, created_at }], has_more, first_id,
//   last_id }; any other status is a failed call, its body { type: 'error', error: { type, message } }.
// - SLICEKIT_CLAUDE names a stand-in for `claude` (below), as in test/bench-run.test.js. It knows
//   three full model IDs and two aliases, and appends every call to a log as one JSON line:
//   { argv, cwd, files } where files lists the cwd's files.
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
// The model the listing adds, which no run file has a trial of.
const NEW = 'claude-sonnet-5-20261115';
const VERSION = '2.0.99 (Claude Code)';
const COST = 0.5;
const DEV_TASK = 'P1-S-01-developer';
const TASKS_JSON = 'docs/benchmark/tasks.json';
const RUNS_DIR = 'docs/benchmark/runs';
const REPORT = 'docs/benchmark/report.md';
const BENCH_WORKFLOW = '.github/workflows/slicekit-bench.yml';
const KEY = 'sk-ant-api03-standin-check-secret-2b8e6d4f1a9c3075';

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
const MODELS = { sonnet: ${JSON.stringify(SONNET)}, opus: ${JSON.stringify(OPUS)}, [${JSON.stringify(SONNET)}]: ${JSON.stringify(SONNET)}, [${JSON.stringify(OPUS)}]: ${JSON.stringify(OPUS)}, [${JSON.stringify(NEW)}]: ${JSON.stringify(NEW)} };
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

// Writes the stand-in and its launcher under dir: a .cmd on Windows, a shell script elsewhere.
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
const modelOf = (c) => c.argv[c.argv.indexOf('--model') + 1];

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
const readText = (root, rel) => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');

// An earlier run file: one scored developer trial of the task with SONNET.
function earlierRun() {
  const numbers = { durationMs: 60000, tokens: 20000, costUsd: COST, turns: 5 };
  return {
    claudeVersion: VERSION,
    startedAt: '2026-11-01T00:00:00.000Z',
    trialsPerModel: 1,
    models: [{ given: SONNET, model: SONNET }],
    tasks: [{ id: DEV_TASK, agent: 'developer', slice: null, lane: null, kind: 'code' }],
    trials: [{
      task: DEV_TASK, agent: 'developer', model: SONNET, given: SONNET, trial: 1, ...numbers, exitCode: 0, isError: false, timedOut: false,
      score: { passed: true, reason: null, ...numbers, reviews: { blockers: 0 }, tests: { passed: true }, check: { findings: 0, blocking: 0 }, changedTests: [] },
    }],
    notRun: [],
  };
}

// A backend project slicekit init has rendered, with the built-in pack's developer task confirmed,
// `bench` and `models` set in its config as given, and, unless report is false, an earlier run file
// with a SONNET row in the report, committed. Its temporary folder, set as TMP, TEMP and TMPDIR,
// is outside the project; the stand-in and the listing files go in its tools folder, also outside.
// Returns { root, tmp, tools, env, log }; env holds no ANTHROPIC_API_KEY and no listing file.
function project({ bench = { cap: 100, trials: 1 }, models = { developer: SONNET }, report = true } = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-bench-check-')));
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
  if (report) {
    writeJson(root, `${RUNS_DIR}/2026-11-01T00-00-00Z.json`, earlierRun());
    const r = runCli(['bench', 'report'], { cwd: root });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(reportRows(readText(root, REPORT), 'developer'), [SONNET], 'the report has a SONNET row only');
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'chore: init, confirmed tasks and an earlier run']);

  const { program, log } = standIn(tools);
  const env = { ...process.env, SLICEKIT_CLAUDE: program, TMP: tmp, TEMP: tmp, TMPDIR: tmp };
  for (const k of Object.keys(env)) if (['ANTHROPIC_API_KEY', 'SLICEKIT_MODELS_FIXTURE'].includes(k.toUpperCase())) delete env[k];
  return { root, tmp, tools, env, log };
}

// Writes a models API response into the tools folder; -> its path.
function modelsFixture(p, status, body) {
  const file = path.join(p.tools, `models-${status}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ status, body }, null, 2)}\n`);
  return file;
}
const listing = (ids) => ({
  data: ids.map((id, i) => ({ type: 'model', id, display_name: id, created_at: `2026-1${i}-01T00:00:00Z` })),
  has_more: false,
  first_id: ids[0] ?? null,
  last_id: ids[ids.length - 1] ?? null,
});

const check = (p, args, extraEnv = {}) => runCli(['bench', 'check', ...args], { cwd: p.root, env: { ...p.env, ...extraEnv } });
const said = (r) => `${r.stdout}\n${r.stderr}`;

function runFiles(root) {
  const dir = path.join(root, ...RUNS_DIR.split('/'));
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
}

// The full model IDs of the rows of the agent's matrix in the report: the first cell of each row of
// the first table under `## <agent>`.
function reportRows(text, agent) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${agent}`);
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  const part = lines.slice(start + 1, end < 0 ? undefined : end);
  const first = part.findIndex((l) => l.trim().startsWith('|'));
  if (first < 0) return [];
  const rows = [];
  for (let i = first + 2; i < part.length && part[i].trim().startsWith('|'); i++) {
    rows.push(part[i].split('|')[1].trim().replace(/^`|`$/g, ''));
  }
  return rows.sort();
}

// Every file under dir, .git included.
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

// The models each trial ran on, sorted, and the tasks each model ran.
function trialModels(log) {
  return [...new Set(trialRuns(log).map(modelOf))].sort();
}
function newRunFile(root) {
  const added = runFiles(root).filter((f) => f !== '2026-11-01T00-00-00Z.json');
  assert.equal(added.length, 1, `one new run file under ${RUNS_DIR}: ${added.join(', ')}`);
  return readJson(root, `${RUNS_DIR}/${added[0]}`);
}

test('a listed model with no report row is run against the current models and gains a row', () => {
  const p = project();
  const fixture = modelsFixture(p, 200, listing([SONNET, NEW]));
  const r = check(p, ['--yes'], { SLICEKIT_MODELS_FIXTURE: fixture, ANTHROPIC_API_KEY: KEY });
  assert.equal(r.code, 0, said(r));
  assert.ok(r.stdout.includes(NEW), `the new model is printed: ${said(r)}`);

  // The new model and the developer's current model ran, and no other model.
  assert.deepEqual(trialModels(p.log), [NEW, SONNET].sort(), 'the trials ran on the new model and the current model');
  const record = newRunFile(p.root);
  const tasksOf = (model) => record.trials.filter((t) => t.model === model).map((t) => t.task).sort();
  assert.deepEqual(tasksOf(NEW), [DEV_TASK]);
  assert.deepEqual(tasksOf(SONNET), tasksOf(NEW), 'the same tasks for both models');

  assert.deepEqual(reportRows(readText(p.root, REPORT), 'developer'), [NEW, SONNET].sort(), 'the report gains a row for the new model');
  assert.deepEqual(readJson(p.root, '.slicekit/config.json').models, { developer: SONNET }, 'no models entry changed');
});

test('with no key a model named by hand is checked', () => {
  const p = project();
  assert.equal(Object.keys(p.env).some((k) => k.toUpperCase() === 'ANTHROPIC_API_KEY'), false, 'no key in the environment');
  const r = check(p, ['--model', NEW, '--yes']);
  assert.equal(r.code, 0, said(r));

  assert.deepEqual(trialModels(p.log), [NEW, SONNET].sort(), 'the trials ran on the named model and the current model');
  const record = newRunFile(p.root);
  assert.ok(record.trials.some((t) => t.model === NEW && t.task === DEV_TASK), 'the named model ran the task');
  assert.deepEqual(reportRows(readText(p.root, REPORT), 'developer'), [NEW, SONNET].sort(), 'the report gains a row for the named model');
});

test('a failed models API call stops the check and runs no trial', () => {
  const p = project();
  const fixture = modelsFixture(p, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
  const before = snapshot(p.root);
  const r = check(p, ['--yes'], { SLICEKIT_MODELS_FIXTURE: fixture, ANTHROPIC_API_KEY: KEY });
  assert.notEqual(r.code, 0, said(r));
  assert.match(said(r), /\b401\b/, 'the API status is named');
  assert.match(said(r), /invalid x-api-key/, "the API's message is named");

  assert.equal(runs(p.log).length, 0, 'no claude -p run started');
  assert.deepEqual(runFiles(p.root), ['2026-11-01T00-00-00Z.json'], 'no run file written');
  assert.deepEqual(snapshot(p.root), before, 'no file written or changed');
});

test('the scheduled workflow opens a pull request and changes no models entry', () => {
  const CRON = '0 6 * * 1';
  const p = project({ bench: { cap: 20, trials: 1, schedule: CRON }, report: false });
  const r = runCli(['workflow', '--write'], { cwd: p.root, env: p.env });
  assert.equal(r.code, 0, said(r));
  const file = path.join(p.root, ...BENCH_WORKFLOW.split('/'));
  assert.ok(fs.existsSync(file), `${BENCH_WORKFLOW} is written: ${said(r)}`);
  assert.ok(fs.existsSync(path.join(p.root, '.github', 'workflows', 'slicekit.yml')), 'the main workflow is still written');
  const yml = fs.readFileSync(file, 'utf8');
  assert.ok(!yml.includes('\r'), 'the workflow is LF');

  // It runs on the cron, and on no push or pull request.
  assert.match(yml, /^\s+schedule:\s*$/m, 'a schedule trigger');
  assert.match(yml, /cron:\s*['"]?0 6 \* \* 1['"]?\s*$/m, `the cron ${CRON}`);
  assert.doesNotMatch(yml, /^\s{2}(push|pull_request|pull_request_target):/m, 'no push or pull request trigger');

  // It runs the check with the key from a repository secret.
  assert.match(yml, /bench check --yes/, 'it runs bench check --yes');
  assert.match(yml, /ANTHROPIC_API_KEY:\s*\$\{\{\s*secrets\.ANTHROPIC_API_KEY\s*\}\}/, 'the key comes from the repository secret');
  assert.ok(!yml.includes('sk-ant-'), 'no key value in the workflow');

  // It opens a pull request holding the run file and the report, and nothing else.
  assert.match(yml, /gh pr create|create-pull-request/, 'it opens a pull request');
  assert.ok(yml.includes(RUNS_DIR), `it adds the run files under ${RUNS_DIR}`);
  assert.ok(yml.includes(REPORT), `it adds the report ${REPORT}`);
  assert.doesNotMatch(yml, /git add (-A|--all|\.(\s|$))|git commit -a/m, 'it adds no file but the run file and the report');
  assert.doesNotMatch(yml, /models apply/, 'it sets no model');
  assert.ok(!yml.includes('.slicekit/config.json'), 'it touches no models entry');
  assert.doesNotMatch(yml, /git push[^\n]*\b(main|master)\b/, 'it pushes to no default branch');

  // Every action is pinned to a full commit sha.
  const uses = [...yml.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 1, 'the workflow uses an action');
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, `${u} is pinned to a sha`);
});

test('with no schedule set no benchmark workflow is written', () => {
  const p = project({ bench: { cap: 20, trials: 1 }, report: false });
  const r = runCli(['workflow', '--write'], { cwd: p.root, env: p.env });
  assert.equal(r.code, 0, said(r));
  assert.ok(fs.existsSync(path.join(p.root, '.github', 'workflows', 'slicekit.yml')), 'the main workflow is written');
  assert.equal(fs.existsSync(path.join(p.root, ...BENCH_WORKFLOW.split('/'))), false, `${BENCH_WORKFLOW} is not written`);
  assert.ok(!r.stdout.includes('slicekit-bench.yml'), r.stdout);
});

test('no file the check wrote holds the API key', () => {
  const p = project();
  const fixture = modelsFixture(p, 200, listing([SONNET, NEW]));
  const r = check(p, ['--yes'], { SLICEKIT_MODELS_FIXTURE: fixture, ANTHROPIC_API_KEY: KEY });
  assert.equal(r.code, 0, said(r));
  assert.ok(!said(r).includes(KEY), 'the key is not printed');
  for (const c of calls(p.log)) assert.ok(!c.argv.some((a) => a.includes(KEY)), 'no key on the command line');

  const files = [...allFiles(p.root), ...allFiles(p.tmp)];
  assert.ok(files.some((f) => f.endsWith(path.join('benchmark', 'report.md'))), 'the report is among the files scanned');
  assert.ok(runFiles(p.root).length === 2, 'the new run file is among the files scanned');
  for (const f of files) {
    assert.ok(!fs.readFileSync(f).includes(Buffer.from(KEY)), `${f} holds the key`);
  }
});

// Review r3, H-2: a listed model or a current model from the `models` map that is not a model ID
// is refused with exit 2 before any claude run, since the probe and the trials start claude
// through cmd.exe on Windows.
test('a listed or current model that is not a model ID is refused and runs no claude', () => {
  const listed = project();
  const crafted = 'claude-x"&calc';
  const fixture = modelsFixture(listed, 200, listing([SONNET, crafted]));
  const before = snapshot(listed.root);
  const r = check(listed, ['--yes'], { SLICEKIT_MODELS_FIXTURE: fixture, ANTHROPIC_API_KEY: KEY });
  assert.equal(r.code, 2, said(r));
  assert.match(r.stderr, /not a model ID: claude-x"&calc/, 'the listed ID is named');
  assert.equal(calls(listed.log).length, 0, 'no claude run, not even --version');
  assert.deepEqual(snapshot(listed.root), before, 'no file written or changed');

  const current = project({ models: { developer: 'claude-y"&echo' } });
  const r2 = check(current, ['--model', NEW, '--yes']);
  assert.equal(r2.code, 2, said(r2));
  assert.match(r2.stderr, /not a model ID: claude-y"&echo/, 'the models entry is named');
  assert.equal(calls(current.log).length, 0, 'no claude run, not even --version');
  assert.deepEqual(runFiles(current.root), ['2026-11-01T00-00-00Z.json'], 'no run file written');
});
