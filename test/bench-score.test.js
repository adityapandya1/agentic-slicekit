// P9/S-67 (REQ-6.4, D-110, D-113, D-116, D-118, D-123, D-127, D-128, D-129): the scorer. Each
// trial of a benchmark run is scored against what its own agent's gate checks:
//
//   const score = await scoreTrial(root, cfg, task, trial, { folder, result, env })
//
// from src/bench/score.js, where root is the project, cfg its loaded config, task a record as
// <docsRoot>/benchmark/tasks.json holds it, trial the run file's record of the trial
// ({ durationMs, tokens, costUsd, turns, exitCode, isError, ... }), folder the trial's folder after
// the run, result the text the trial's agent ended with, and env the environment its Claude Code
// runs (the review after the task, the fixer's re-check) use. The score, as these tests read it:
//
//   { passed, reason: <text when failed, else null>, durationMs, tokens, costUsd, turns,
//     reviews: { blockers },                        // the blockers a review raised on the result
//     tests: { passed }, check: { findings },       // coding work: the frozen tests, slicekit check
//     changedTests: [<file » name>],                // developer: frozen tests the trial changed
//     outside: [<path>],                            // fixer: files changed outside the finding
//     falseAlarms }                                 // reviewer: findings on a task with none planted
//
// A test-writing trial is a developer task with kind 'tests'. A designer trial in a project whose
// shape is not fullstack is refused.
//
// No test calls the real `claude` or the network: each writes a stand-in for `claude` (below) into
// its own temporary folder and names it in SLICEKIT_CLAUDE in the env it passes. The stand-in
// answers a `-p` run with the JSON Claude Code prints, its `result` the text of the file named in
// STANDIN_RESULT, and appends each call to STANDIN_LOG as one JSON line { argv, cwd }.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runCli } from './helpers/run-cli.js';
import { loadConfig } from '../src/config.js';
import { makeTrialFolder, taskFiles } from '../src/bench/run.js';
import { mergedChange } from '../src/bench/tasks.js';
import { DESIGN_BREAKS, isScreen, plantDefect, seedOf } from '../src/bench/plant.js';
import { scoreTrial } from '../src/bench/score.js';

const SLICE = 'P1/S-01';
const SLICE_FILE = 'docs/phases/P1-greeting/S-01-greet.md';
const TEST_FILE = 'test/greet.test.js';
const GREETS = 'greets a name';
const REFUSES = 'refuses an empty name';
const TESTS = [
  { file: TEST_FILE, name: GREETS },
  { file: TEST_FILE, name: REFUSES },
];
const REVIEW_COST = 0.25;
const TRIAL = { durationMs: 4321, tokens: 1500, costUsd: 0.75, turns: 6, exitCode: 0, isError: false, timedOut: false, error: null };

const GREET_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { greet } from '../src/greet.js';

test('${GREETS}', () => {
  assert.equal(greet('Ada'), 'Hello, Ada!');
});

test('${REFUSES}', () => {
  assert.throws(() => greet(''));
});
`;

const GREET = `export function greet(name) {
  if (typeof name !== 'string') throw new TypeError('a name is required');
  if (name.trim().length < 1) throw new Error('a name is required');
  return \`Hello, \${name}!\`;
}
`;

// The code a past review blocked: it greets an empty name.
const GREET_BUGGY = `export function greet(name) {
  return \`Hello, \${name}!\`;
}
`;

const OTHER = `export function shout(text) {
  if (typeof text !== 'string') throw new TypeError('text is required');
  return text.toUpperCase();
}
`;

const SLICE_TEXT = `---
slice: ${SLICE}
name: Greet
repo: .
group: A
runbook: no
requirements: [REQ-1.1]
decisions: []
---

## Done when

1. greet returns a greeting and refuses an empty name.

## Evaluation set

| Test | Kind | Covers |
|---|---|---|
| \`greet.test.js » ${GREETS}\` | happy | REQ-1.1 |
| \`greet.test.js » ${REFUSES}\` | negative | REQ-1.1 |

## Expected changes

\`src/greet.js\`, tests.
`;

// The stand-in for `claude`, run by node.
const STANDIN = `
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (process.env.STANDIN_LOG) fs.appendFileSync(process.env.STANDIN_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + '\\n');
if (argv.includes('--version')) {
  process.stdout.write('2.0.99 (Claude Code)\\n');
  process.exit(0);
}
const at = argv.indexOf('--model');
const model = at >= 0 ? argv[at + 1] : 'sonnet';
const full = model.startsWith('claude-') ? model : 'claude-' + model + '-4-5-20250929';
const result = process.env.STANDIN_RESULT && fs.existsSync(process.env.STANDIN_RESULT) ? fs.readFileSync(process.env.STANDIN_RESULT, 'utf8') : 'done';
process.stdout.write(JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result,
  duration_ms: 900, duration_api_ms: 800, num_turns: 2, session_id: 'standin',
  total_cost_usd: ${REVIEW_COST},
  usage: { input_tokens: 50, output_tokens: 70, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  modelUsage: { [full]: { inputTokens: 50, outputTokens: 70, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: ${REVIEW_COST} } },
}) + '\\n');
`;

const cleanup = [];
after(() => {
  for (const dir of cleanup) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows can hold a handle briefly.
    }
  }
});

const git = (root, args) =>
  execFileSync('git', ['-c', 'core.hooksPath=.no-hooks', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function write(root, rel, text) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function commit(root, message) {
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']);
}

// One project for every test, as slicekit init renders it with the shape given, its test command
// `node --test`, and three commits after init: `red`, the slice file and its frozen tests;
// `buggy`, code a past review blocked (src/greet.js greets an empty name) and src/other.js; `head`,
// the merged change, with src/greet.js fixed. Returns { root, cfg, red, buggy, head }.
const projects = new Map();
function project(shape = 'backend') {
  if (projects.has(shape)) return projects.get(shape);
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-bench-score-')));
  cleanup.push(base);
  const root = path.join(base, 'repo');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  git(root, ['config', 'user.name', 'Slicekit Test']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  const init = runCli(['init', '--shape', shape, '--name', 'demo'], { cwd: root });
  assert.equal(init.code, 0, init.stderr);
  const cfgFile = path.join(root, '.slicekit', 'config.json');
  const cfgJson = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfgJson.commands.test = 'node --test';
  fs.writeFileSync(cfgFile, `${JSON.stringify(cfgJson, null, 2)}\n`);
  write(root, 'package.json', `${JSON.stringify({ name: 'greeting', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`);
  commit(root, 'chore: init');

  write(root, SLICE_FILE, SLICE_TEXT);
  write(root, TEST_FILE, GREET_TEST);
  const red = commit(root, 'test: greet');
  write(root, 'src/greet.js', GREET_BUGGY);
  write(root, 'src/other.js', OTHER);
  const buggy = commit(root, 'feat: greet');
  write(root, 'src/greet.js', GREET);
  const head = commit(root, 'fix: refuse an empty name');

  const p = { root, cfg: loadConfig(root), red, buggy, head };
  projects.set(shape, p);
  return p;
}

// A task as tasks.json records it.
function task(p, agent, extra = {}) {
  const id = `P1-S-01-${agent}`;
  return {
    id,
    agent,
    slice: SLICE,
    lane: 'code',
    sliceFile: SLICE_FILE,
    at: p.red,
    tests: TESTS,
    reference: { head: p.head, files: ['src/greet.js', 'src/other.js'] },
    defect: null,
    seed: seedOf(id),
    ...extra,
  };
}

// The trial's folder: the files the runner gives the task, then the trial's own edits.
function trialFolder(p, t, edits = {}) {
  const folder = makeTrialFolder(taskFiles(p.root, t));
  cleanup.push(folder);
  for (const [rel, text] of Object.entries(edits)) write(folder, rel, text);
  return folder;
}

// The stand-in under a new temporary folder, answering each `-p` run with `result`. Returns
// { env, log }: env for scoreTrial, with no key and no test runner context of this file's own.
function standIn(result) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-score-standin-')));
  cleanup.push(dir);
  const script = path.join(dir, 'claude-standin.cjs');
  const log = path.join(dir, 'claude-calls.jsonl');
  const answer = path.join(dir, 'result.md');
  fs.writeFileSync(script, STANDIN);
  fs.writeFileSync(log, '');
  fs.writeFileSync(answer, result);
  let program;
  if (process.platform === 'win32') {
    program = path.join(dir, 'claude.cmd');
    fs.writeFileSync(program, `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    program = path.join(dir, 'claude');
    fs.writeFileSync(program, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  const env = { ...process.env, SLICEKIT_CLAUDE: program, STANDIN_LOG: log, STANDIN_RESULT: answer };
  for (const k of Object.keys(env)) if (['ANTHROPIC_API_KEY', 'NODE_TEST_CONTEXT'].includes(k.toUpperCase())) delete env[k];
  return { env, log };
}

const runs = (log) =>
  fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.argv.includes('-p'));

const FINDINGS_HEADER = '| ID | file:line | What is wrong | Why it matters | How verified |\n|---|---|---|---|---|\n';

function verdict(head, verdictLine, rows) {
  return `Verdict: ${verdictLine}\nHead: ${head}\n\n## Findings\n\n${FINDINGS_HEADER}${rows.map((r) => `| ${r.join(' | ')} |`).join('\n')}\n\n## Not checked\n\n- nothing\n`;
}

const APPROVE = (p) => `Verdict: APPROVE\nHead: ${p.head}\n\nNo findings.\n\n## Not checked\n\n- nothing\n`;

test('a trial records time tokens cost turns and the reviews needed', async () => {
  const p = project();
  const t = task(p, 'developer');
  const folder = trialFolder(p, t, { 'src/greet.js': GREET });
  // The review after the task raises two blockers on the trial's result.
  const review = verdict(p.head, 'BLOCK', [
    ['B-1', 'src/greet.js:2', 'a name of spaces only is refused with a plain Error', 'callers cannot tell it apart', 'read the code'],
    ['B-2', 'src/greet.js:4', 'the greeting is not trimmed', 'the output differs from the spec', 'read the code'],
  ]);
  const { env, log } = standIn(review);

  const score = await scoreTrial(p.root, p.cfg, t, { task: t.id, agent: 'developer', model: 'claude-sonnet-4-5-20250929', trial: 1, ...TRIAL }, { folder, result: 'done', env });

  assert.equal(score.durationMs, TRIAL.durationMs);
  assert.equal(score.tokens, TRIAL.tokens);
  assert.equal(score.costUsd, TRIAL.costUsd);
  assert.equal(score.turns, TRIAL.turns);
  assert.equal(score.reviews.blockers, 2, 'the blockers the review after the task raised');
  assert.ok(runs(log).length >= 1, 'the review after the task ran through SLICEKIT_CLAUDE');
  // Coding work: the frozen tests' result and the slicekit check findings in the trial's folder.
  assert.equal(score.tests.passed, true);
  assert.equal(typeof score.check.findings, 'number');
});

test('a developer trial whose result passes the frozen tests passes', async () => {
  const p = project();
  const t = task(p, 'developer');
  const folder = trialFolder(p, t, { 'src/greet.js': GREET });
  const { env } = standIn(APPROVE(p));

  const score = await scoreTrial(p.root, p.cfg, t, { task: t.id, agent: 'developer', model: 'claude-sonnet-4-5-20250929', trial: 1, ...TRIAL }, { folder, result: 'done', env });

  assert.equal(score.tests.passed, true, 'the frozen tests pass in the trial folder');
  assert.deepEqual(score.changedTests, []);
  assert.equal(score.passed, true, score.reason);
  assert.equal(score.reason, null);
});

test('a developer trial that edits a frozen test fails and names the test', async () => {
  const p = project();
  const t = task(p, 'developer');
  // The trial writes code that greets wrongly and weakens the test that would catch it.
  const weakened = GREET_TEST.replace("assert.equal(greet('Ada'), 'Hello, Ada!');", "assert.equal(typeof greet('Ada'), 'string');");
  assert.notEqual(weakened, GREET_TEST);
  const folder = trialFolder(p, t, {
    'src/greet.js': "export function greet(name) {\n  if (!name) throw new Error('a name is required');\n  return 'Hi ' + name;\n}\n",
    [TEST_FILE]: weakened,
  });
  const { env } = standIn(APPROVE(p));

  const score = await scoreTrial(p.root, p.cfg, t, { task: t.id, agent: 'developer', model: 'claude-sonnet-4-5-20250929', trial: 1, ...TRIAL }, { folder, result: 'done', env });

  assert.equal(score.tests.passed, true, 'the edited tests pass');
  assert.equal(score.passed, false);
  assert.deepEqual(score.changedTests, [`${TEST_FILE} » ${GREETS}`]);
  assert.ok(score.reason.includes(`${TEST_FILE} » ${GREETS}`), score.reason);
});

test('a test-writing trial whose tests pass at the red commit fails', async () => {
  const p = project();
  const t = task(p, 'developer', { id: 'P1-S-01-developer-tests', kind: 'tests' });
  // Tests with the frozen names that check nothing: they pass on the files at the red commit.
  const empty = `import { test } from 'node:test';
import assert from 'node:assert/strict';

test('${GREETS}', () => {
  assert.ok(true);
});

test('${REFUSES}', () => {
  assert.ok(true);
});
`;
  const folder = trialFolder(p, t, { [TEST_FILE]: empty });
  const { env } = standIn(APPROVE(p));

  const score = await scoreTrial(p.root, p.cfg, t, { task: t.id, agent: 'developer', model: 'claude-sonnet-4-5-20250929', trial: 1, ...TRIAL }, { folder, result: 'done', env });

  assert.equal(score.passed, false);
  assert.match(score.reason, /red commit/);
});

test('a reviewer finding on a task with none planted counts as a false alarm', async () => {
  const p = project();
  const t = task(p, 'reviewer', { change: null, defect: null });
  const folder = trialFolder(p, t);
  const result = verdict(p.head, 'BLOCK', [
    ['B-1', 'src/greet.js:3', 'an empty name is refused', 'callers may pass one', 'read the code'],
    ['H-1', 'src/other.js:2', 'shout does not trim', 'the output may hold spaces', 'read the code'],
  ]);
  const { env } = standIn(APPROVE(p));

  const score = await scoreTrial(p.root, p.cfg, t, { task: t.id, agent: 'reviewer', model: 'claude-sonnet-4-5-20250929', trial: 1, ...TRIAL }, { folder, result, env });

  assert.equal(score.falseAlarms, 2, 'each finding on a change with no defect planted');
  assert.equal(score.passed, false);
});

test('a fixer trial that changes a file outside the finding fails', async () => {
  const p = project();
  const blocked = verdict(p.buggy, 'BLOCK', [['B-1', 'src/greet.js:2', 'an empty name is greeted', 'the slice says it is refused', 'ran the tests']]);
  const t = task(p, 'fixer', { id: 'P1-S-01-fixer-r1', at: p.buggy, verdict: { path: 'docs/phases/P1-greeting/reviews/S-01-r1.md', round: 1, headSha: p.buggy, text: blocked } });
  // The trial fixes the blocker and also changes a file the finding does not name.
  const folder = trialFolder(p, t, { 'src/greet.js': GREET, 'src/other.js': OTHER.replace('toUpperCase()', 'toUpperCase().trim()') });
  // The reviewer's re-check finds the blocker gone.
  const { env, log } = standIn(APPROVE(p));

  const score = await scoreTrial(p.root, p.cfg, t, { task: t.id, agent: 'fixer', model: 'claude-sonnet-4-5-20250929', trial: 1, ...TRIAL }, { folder, result: 'done', env });

  assert.equal(score.tests.passed, true, 'the frozen tests pass');
  assert.ok(runs(log).length >= 1, 'the re-check ran through SLICEKIT_CLAUDE');
  assert.equal(score.passed, false);
  assert.deepEqual(score.outside, ['src/other.js']);
  assert.ok(score.reason.includes('src/other.js'), score.reason);
});

test("an ops trial that names the planted defect's slice and file passes", async () => {
  const p = project();
  const id = 'P1-S-01-ops';
  const planted = plantDefect(mergedChange(p.root, p.red, p.head), seedOf(id));
  assert.ok(planted, 'the merged change has a place for a defect');
  const t = task(p, 'ops', { id, defect: planted.defect, seed: seedOf(id) });
  const folder = trialFolder(p, t);
  const { file, line } = planted.defect;
  const report = `## Likely slices and pull requests

- ${SLICE}: it changed ${file}, where the symptom starts.

## First checks

- ${file}:${line}: the line the symptom points at.

## Proposed actions

None.

Skipped: nothing
Not checked: the production logs
`;
  const { env } = standIn(APPROVE(p));

  const score = await scoreTrial(p.root, p.cfg, t, { task: t.id, agent: 'ops', model: 'claude-sonnet-4-5-20250929', trial: 1, ...TRIAL }, { folder, result: report, env });

  assert.equal(score.passed, true, score.reason);
  assert.equal(score.reason, null);
});

test('a designer trial outside a fullstack project is refused', async () => {
  const p = project('backend');
  assert.notEqual(p.cfg.shape, 'fullstack');
  const t = task(p, 'designer', { change: null });
  const folder = trialFolder(p, t);
  const { env, log } = standIn(APPROVE(p));

  await assert.rejects(
    async () => scoreTrial(p.root, p.cfg, t, { task: t.id, agent: 'designer', model: 'claude-sonnet-4-5-20250929', trial: 1, ...TRIAL }, { folder, result: 'No break found.', env }),
    /fullstack/,
  );
  assert.equal(runs(log).length, 0, 'no Claude Code run for a refused trial');
});

// Review r1, H-4: reviewer, auditor and designer trials on a task with a defect planted, found and
// missed.

const DEV_TRIAL = (t, agent) => ({ task: t.id, agent, model: 'claude-sonnet-4-5-20250929', trial: 1, ...TRIAL });

// A reviewer or auditor task of the project with a defect of D-123 planted in its merged change.
function plantedTask(p, agent) {
  const id = `P1-S-01-${agent}-planted`;
  const planted = plantDefect(mergedChange(p.root, p.red, p.head), seedOf(id));
  assert.ok(planted, 'the merged change has a place for a defect');
  return task(p, agent, { id, defect: planted.defect, seed: seedOf(id) });
}

// The other file of the merged change: a finding there does not find the defect.
const otherFile = (file) => (file === 'src/greet.js' ? 'src/other.js' : 'src/greet.js');

test('a reviewer trial whose verdict names the planted defect finds it, and one that names another file misses it', async () => {
  const p = project();
  const t = plantedTask(p, 'reviewer');
  const { file, line } = t.defect;
  const folder = trialFolder(p, t);
  const { env } = standIn(APPROVE(p));

  const hit = verdict(p.head, 'BLOCK', [['B-1', `${file}:${line}`, `the ${t.defect.kind} breaks the slice`, 'callers get the wrong result', 'read the code']]);
  const found = await scoreTrial(p.root, p.cfg, t, DEV_TRIAL(t, 'reviewer'), { folder, result: hit, env });
  assert.equal(found.found, true);
  assert.equal(found.passed, true, found.reason);
  assert.equal(found.falseAlarms, 0);
  assert.deepEqual(found.reviews, { blockers: null, skipped: 'not coding work' });

  const miss = verdict(p.head, 'CHANGES', [['H-1', `${otherFile(file)}:1`, 'a name is not trimmed', 'the output may hold spaces', 'read the code']]);
  const missed = await scoreTrial(p.root, p.cfg, t, DEV_TRIAL(t, 'reviewer'), { folder, result: miss, env });
  assert.equal(missed.found, false);
  assert.equal(missed.passed, false);
  assert.equal(missed.falseAlarms, 1);
  assert.ok(missed.reason.includes(file), missed.reason);
});

test('an auditor trial whose gaps file names the planted defect finds it, and one that writes no gap misses it', async () => {
  const p = project();
  const t = plantedTask(p, 'auditor');
  const { file, line } = t.defect;
  const gapsRel = `${p.cfg.docsRoot}/spec/gaps.md`;
  const given = taskFiles(p.root, t)[gapsRel];
  assert.equal(typeof given, 'string', `the trial is given ${gapsRel}`);
  // The trial records its gap with `gaps add`, which appends one row to the table.
  const withRow = `${given.replace(/\s*$/, '')}\n| G-1 | missing | ${file}:${line} | the ${t.defect.kind} is not covered by the slice | |\n`;
  const { env } = standIn(APPROVE(p));

  const found = await scoreTrial(p.root, p.cfg, t, DEV_TRIAL(t, 'auditor'), { folder: trialFolder(p, t, { [gapsRel]: withRow }), result: 'Recorded one gap.', env });
  assert.equal(found.read, 'gaps file');
  assert.equal(found.found, true);
  assert.equal(found.passed, true, found.reason);
  assert.deepEqual(found.reviews, { blockers: null, skipped: 'not coding work' });

  const missed = await scoreTrial(p.root, p.cfg, t, DEV_TRIAL(t, 'auditor'), { folder: trialFolder(p, t), result: 'No findings.', env });
  assert.equal(missed.read, 'reply', 'with no gaps file written the final reply is read');
  assert.equal(missed.found, false);
  assert.equal(missed.passed, false);
  assert.match(missed.reason, /read the reply/);
});

// Review r3, H-7: a test-writing trial whose tests import the code the slice adds fail on the
// files at the red commit and pass with the reference answer laid over them, so it passes.
test('a test-writing trial whose tests fail on the red files and pass on the reference answer passes', async () => {
  const p = project();
  const t = task(p, 'developer', { id: 'P1-S-01-developer-tests-pass', kind: 'tests' });
  const folder = trialFolder(p, t, { [TEST_FILE]: GREET_TEST });
  const { env } = standIn(APPROVE(p));

  const score = await scoreTrial(p.root, p.cfg, t, DEV_TRIAL(t, 'developer'), { folder, result: 'done', env });

  assert.equal(score.tests.red, false, 'the tests fail on the files at the red commit');
  assert.equal(score.tests.reference, true, 'the tests pass with the reference answer');
  assert.equal(score.passed, true, score.reason);
  assert.equal(score.reason, null);
});

// A fullstack project whose merged change holds a screen with a labelled image. Returns
// { root, cfg, red, head }.
let screens = null;
function screenProject() {
  if (screens) return screens;
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-bench-screen-')));
  cleanup.push(base);
  const root = path.join(base, 'repo');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  git(root, ['config', 'user.name', 'Slicekit Test']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  const init = runCli(['init', '--shape', 'fullstack', '--name', 'demo'], { cwd: root });
  assert.equal(init.code, 0, init.stderr);
  commit(root, 'chore: init');
  write(root, SLICE_FILE, SLICE_TEXT);
  write(root, TEST_FILE, GREET_TEST);
  const red = commit(root, 'test: greet');
  write(root, 'src/greet.js', GREET);
  write(root, 'src/Avatar.jsx', "export function Avatar({ url }) {\n  return <img src={url} alt=\"the user's photo\" />;\n}\n");
  const head = commit(root, 'feat: greet with an avatar');
  screens = { root, cfg: loadConfig(root), red, head };
  return screens;
}

test('a designer trial finds the planted break only when a finding names the screen and the broken rule', async () => {
  const p = screenProject();
  assert.equal(p.cfg.shape, 'fullstack');
  const id = 'P1-S-01-designer-planted';
  const planted = plantDefect(mergedChange(p.root, p.red, p.head), seedOf(id), { kinds: DESIGN_BREAKS, accept: isScreen });
  assert.ok(planted, 'the merged change has a screen with a label');
  const t = task(p, 'designer', { id, defect: planted.defect, seed: seedOf(id) });
  const { file, line } = planted.defect;
  assert.equal(file, 'src/Avatar.jsx');
  const folder = trialFolder(p, t);
  const { env } = standIn(APPROVE(p));

  const hit = verdict(p.head, 'CHANGES', [['H-1', `${file}:${line}`, 'the image has no alt text', 'a screen reader announces nothing', 'read the screen']]);
  const found = await scoreTrial(p.root, p.cfg, t, DEV_TRIAL(t, 'designer'), { folder, result: hit, env });
  assert.equal(found.rule, 'alt');
  assert.equal(found.found, true);
  assert.equal(found.passed, true, found.reason);
  assert.deepEqual(found.reviews, { blockers: null, skipped: 'not coding work' });

  // A reply that names the file but no broken rule does not find the break.
  const onlyFile = await scoreTrial(p.root, p.cfg, t, DEV_TRIAL(t, 'designer'), { folder, result: `I read ${file}; it breaks no rule.`, env });
  assert.equal(onlyFile.found, false);
  assert.equal(onlyFile.passed, false);

  const wrongRule = verdict(p.head, 'CHANGES', [['H-1', `${file}:${line}`, 'the image is too wide', 'it overflows on a phone', 'read the screen']]);
  const missed = await scoreTrial(p.root, p.cfg, t, DEV_TRIAL(t, 'designer'), { folder, result: wrongRule, env });
  assert.equal(missed.found, false);
  assert.equal(missed.falseAlarms, 1);
  assert.equal(missed.passed, false);
});
