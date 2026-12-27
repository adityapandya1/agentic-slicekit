// P9/S-65 (REQ-6.2, D-116, D-123, D-127, D-129): `slicekit bench pick` suggests benchmark tasks from
// the merged slices that have frozen tests, one per line as `<task id> <agent> <slice> <lane>`,
// covering each agent the project has and both lanes. A task holds the slice file, the files at the
// slice's red commit and its frozen tests; the merged change is kept apart as the hidden reference
// answer. A reviewer, auditor or ops task plants one defect of D-123 in the merged change, or none,
// and records which; a fixer task replays a past verdict with a blocker. `bench pick` writes nothing;
// `bench pick --confirm` writes `<docsRoot>/benchmark/tasks.json`. A project with no merged slice
// gets the built-in pack under `templates/bench/pack/`, made from `examples/backend`.
//
// The task shape these tests read from `suggestTasks(root, cfg)`:
//   { id, agent, slice, lane: 'code' | 'quick', sliceFile, files: { <path>: <text> }, tests: [{ file, name }],
//     reference: { <path>: <text> }, change?: { <path>: <text> }, defect: null | { kind, file }, seed?,
//     verdict?: { path, round, headSha } }
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { runCli } from './helpers/run-cli.js';

// The modules under test, loaded in each test, so each test fails by its name while they are missing.
const bench = async () => ({ ...(await import('../src/bench/tasks.js')), ...(await import('../src/bench/plant.js')) });

const KIT = fileURLToPath(new URL('../', import.meta.url));
const BACKEND_AGENTS = ['auditor', 'developer', 'fixer', 'ops', 'reviewer'];
const PLANTED = ['reviewer', 'auditor', 'ops'];
const LINE = /^(\S+) (auditor|designer|developer|fixer|ops|reviewer) (P\d+\/S-\d+[a-z]*) (code|quick)$/;
const TASKS_JSON = 'docs/benchmark/tasks.json';

// git in the fixture, with no hook of the project in the way.
const git = (root, args) =>
  execFileSync('git', ['-c', 'core.hooksPath=.no-hooks', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function write(root, rel, text) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function commitAll(root, message) {
  git(root, ['add', '-A']);
  git(root, ['commit', '--allow-empty', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']);
}

// A backend project slicekit init has rendered, in a fresh git repository with one commit.
function project() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-bench-')));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  git(root, ['config', 'user.name', 'Slicekit Test']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  const r = runCli(['init', '--shape', 'backend', '--name', 'demo'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  commitAll(root, 'chore: init');
  return root;
}

function sliceText(id, n, { lane = null, test: name, file }) {
  return [
    '---',
    `slice: ${id}`,
    `name: Fixture ${n}`,
    'repo: .',
    'group: B',
    'runbook: no',
    ...(lane ? [`lane: ${lane}`] : []),
    'requirements: [REQ-1.1]',
    'decisions: []',
    '---',
    '',
    '## Done when',
    '',
    '1. It works.',
    '',
    '## Evaluation set',
    '',
    '| Test | Kind | Covers |',
    '|---|---|---|',
    `| \`${path.posix.basename(name.file)} » ${name.name}\` | happy | REQ-1.1 |`,
    '',
    '## Expected changes',
    '',
    `\`${file}\`, tests.`,
    '',
  ].join('\n');
}

const sliceRel = (n) => `docs/phases/P1-x/S-0${n}-a.md`;
const stateRel = (n) => `.slicekit/state/P1-S-0${n}.json`;

// Code with something each defect of D-123 can change: a bound, a condition, a check and an error.
const code = (fn, bound) =>
  [
    `export function ${fn}(n, max) {`,
    "  if (typeof n !== 'number') throw new TypeError('n must be a number');",
    '  if (n < 0) return false;',
    '  try {',
    `    return n < max + ${bound};`,
    '  } catch (err) {',
    '    throw err;',
    '  }',
    '}',
    '',
  ].join('\n');

function mergedState(id, { redCommit, headSha, frozen, verdicts = [] }) {
  return {
    slice: id,
    state: 'merged',
    branch: null,
    pr: { number: 1, url: 'https://example.test/pr/1', headSha },
    redCommit,
    frozenTests: frozen,
    unfrozen: [],
    verdicts,
    ci: { sha: headSha, status: 'success', url: 'https://example.test/runs/1' },
    mergedAt: '2026-11-28T10:00:00Z',
    handoff: null,
    history: [],
  };
}

const BUGGY = code('inRange', 1);
const FIXED = code('inRange', 0);
const VERDICT_REL = '.slicekit/reviews/P1-S-01-r1.md';

// Four merged slices: P1/S-01 (code, a verdict with a blocker before its fix), P1/S-02 (quick lane),
// P1/S-03 (code) and P1/S-04 (merged with no frozen tests). Returns the project and what each slice
// merged.
function fixture() {
  const root = project();
  const merged = {};

  // P1/S-01: red commit with its test; a first change a verdict blocks; the fix the pull request merged.
  const t1 = { file: 'test/a.test.js', name: 'in range works' };
  write(root, sliceRel(1), sliceText('P1/S-01', 1, { test: t1, file: 'src/a.js' }));
  write(root, t1.file, "import { test } from 'node:test';\ntest('in range works', () => {});\n");
  const red1 = commitAll(root, 'test(P1/S-01): red');
  write(root, 'src/a.js', BUGGY);
  const blocked = commitAll(root, 'feat(P1/S-01): in range');
  write(root, VERDICT_REL, [
    'Verdict: BLOCK',
    `Head: ${blocked}`,
    '',
    '| ID | File:line | What is wrong | Why it matters | How verified |',
    '|---|---|---|---|---|',
    '| B-1 | src/a.js:5 | the bound is one past max | a value equal to max passes | `node --test` printed "fail 1" |',
    '',
    '## Checklists run',
    '',
    '- correctness',
    '',
    '## Not checked',
    '',
    '- performance',
    '',
  ].join('\n'));
  write(root, 'src/a.js', FIXED);
  const head1 = commitAll(root, 'fix(P1/S-01): B-1');
  merged['P1/S-01'] = { 'src/a.js': FIXED };
  write(root, stateRel(1), `${JSON.stringify(mergedState('P1/S-01', {
    redCommit: red1,
    headSha: head1,
    frozen: [t1],
    verdicts: [
      { round: 1, path: VERDICT_REL, blockers: 1, independent: false, headSha: blocked },
      { round: 2, path: '.slicekit/reviews/P1-S-01-r2.md', blockers: 0, independent: false, headSha: head1 },
    ],
  }), null, 2)}\n`);

  // P1/S-02, quick lane: a change to a document.
  const t2 = { file: 'test/b.test.js', name: 'notes are linked' };
  write(root, sliceRel(2), sliceText('P1/S-02', 2, { lane: 'quick', test: t2, file: 'docs/notes.md' }));
  write(root, t2.file, "import { test } from 'node:test';\ntest('notes are linked', () => {});\n");
  const red2 = commitAll(root, 'test(P1/S-02): red');
  const NOTES = '# Notes\n\nSee [the guide](guide.md) for the steps.\n';
  write(root, 'docs/notes.md', NOTES);
  const head2 = commitAll(root, 'docs(P1/S-02): notes');
  merged['P1/S-02'] = { 'docs/notes.md': NOTES };
  write(root, stateRel(2), `${JSON.stringify(mergedState('P1/S-02', { redCommit: red2, headSha: head2, frozen: [t2] }), null, 2)}\n`);

  // P1/S-03, code lane.
  const t3 = { file: 'test/c.test.js', name: 'below works' };
  write(root, sliceRel(3), sliceText('P1/S-03', 3, { test: t3, file: 'src/c.js' }));
  write(root, t3.file, "import { test } from 'node:test';\ntest('below works', () => {});\n");
  const red3 = commitAll(root, 'test(P1/S-03): red');
  const BELOW = code('below', 0);
  write(root, 'src/c.js', BELOW);
  const head3 = commitAll(root, 'feat(P1/S-03): below');
  merged['P1/S-03'] = { 'src/c.js': BELOW };
  write(root, stateRel(3), `${JSON.stringify(mergedState('P1/S-03', { redCommit: red3, headSha: head3, frozen: [t3] }), null, 2)}\n`);

  // P1/S-04: merged, but with no frozen tests and no red commit.
  write(root, sliceRel(4), sliceText('P1/S-04', 4, { test: { file: 'test/d.test.js', name: 'd works' }, file: 'src/d.js' }));
  write(root, 'src/d.js', code('d', 0));
  const head4 = commitAll(root, 'feat(P1/S-04): d');
  write(root, stateRel(4), `${JSON.stringify(mergedState('P1/S-04', { redCommit: null, headSha: head4, frozen: [] }), null, 2)}\n`);

  commitAll(root, 'chore(slicekit): state');
  return { root, merged, red: { 'P1/S-01': red1, 'P1/S-02': red2, 'P1/S-03': red3 }, blocked, tests: { 'P1/S-01': t1, 'P1/S-02': t2, 'P1/S-03': t3 } };
}

const outLines = (stdout) => stdout.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
const taskLines = (stdout) => outLines(stdout).filter((l) => LINE.test(l)).map((l) => {
  const [, id, agent, slice, lane] = l.match(LINE);
  return { id, agent, slice, lane };
});

// Every file under root but .git, as a map from its path (with /) to its content.
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(root, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return out;
}

const showAt = (root, sha, rel) => git(root, ['show', `${sha}:${rel}`]).replace(/\r\n/g, '\n');
const norm = (text) => String(text).replace(/\r\n/g, '\n').trimEnd();

test('pick lists merged slices with frozen tests and a quick one among them', async () => {
  const { suggestTasks } = await bench();
  const { root } = fixture();
  const r = runCli(['bench', 'pick'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  const listed = taskLines(r.stdout);
  assert.ok(listed.length > 0, `no line of the form <task id> <agent> <slice> <lane>:\n${r.stdout}`);

  // From the merged slices with frozen tests only, on both lanes, each agent of the project covered.
  const slices = new Set(listed.map((t) => t.slice));
  for (const id of ['P1/S-01', 'P1/S-02', 'P1/S-03']) assert.ok(slices.has(id), `${id} is not suggested:\n${r.stdout}`);
  assert.ok(listed.some((t) => t.slice === 'P1/S-02' && t.lane === 'quick'), `no quick task from P1/S-02:\n${r.stdout}`);
  assert.ok(listed.some((t) => t.lane === 'code'), `no code task:\n${r.stdout}`);
  assert.ok(listed.every((t) => (t.slice === 'P1/S-02' ? 'quick' : 'code') === t.lane), `a task names the wrong lane:\n${r.stdout}`);
  const agents = new Set(listed.map((t) => t.agent));
  for (const agent of BACKEND_AGENTS) assert.ok(agents.has(agent), `no ${agent} task:\n${r.stdout}`);
  // A designer task exists only in a fullstack project.
  assert.ok(!agents.has('designer'), `a backend project got a designer task:\n${r.stdout}`);
  // Task ids are unique.
  assert.equal(new Set(listed.map((t) => t.id)).size, listed.length, `a task id repeats:\n${r.stdout}`);

  // The module lists the same tasks the command prints.
  const tasks = suggestTasks(root, loadConfig(root));
  assert.deepEqual(tasks.map((t) => t.id).sort(), listed.map((t) => t.id).sort());
});

test('a task holds no file of the merged change', async () => {
  const { suggestTasks } = await bench();
  const { root, merged, red, blocked, tests } = fixture();
  const tasks = suggestTasks(root, loadConfig(root));
  assert.ok(tasks.length > 0, 'no task is suggested');
  for (const task of tasks) {
    const change = merged[task.slice];
    assert.ok(change, `${task.id} is from ${task.slice}, which is not a merged slice with frozen tests`);

    // The merged change is kept apart as the hidden reference answer.
    assert.deepEqual(Object.keys(task.reference ?? {}).sort(), Object.keys(change).sort(), `${task.id}: the reference answer`);
    for (const [rel, text] of Object.entries(change)) assert.equal(norm(task.reference[rel]), norm(text), `${task.id}: reference ${rel}`);

    // The task's files hold no file as the merged change left it.
    for (const [rel, text] of Object.entries(change)) {
      if (rel in task.files) assert.notEqual(norm(task.files[rel]), norm(text), `${task.id} holds ${rel} as merged`);
    }

    // The slice file and its frozen tests, read at the red commit (a fixer task: at the verdict's head).
    const at = task.agent === 'fixer' ? blocked : red[task.slice];
    assert.equal(task.sliceFile, `docs/phases/P1-x/S-0${task.slice.slice(-1)}-a.md`, `${task.id}: the slice file`);
    assert.deepEqual(task.tests, [tests[task.slice]], `${task.id}: the frozen tests`);
    const testFile = tests[task.slice].file;
    assert.equal(norm(task.files[testFile]), norm(showAt(root, at, testFile)), `${task.id}: ${testFile} at ${at}`);
    if (task.agent !== 'fixer') {
      // The tree at the red commit: what the slice changed is not there yet.
      for (const rel of Object.keys(change)) assert.ok(!(rel in task.files), `${task.id} holds ${rel}, which the red commit has not`);
    }
  }

  // Nothing of the merged change reaches the printed list.
  const r = runCli(['bench', 'pick'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes('n < max + 0'), `the printed list holds the merged code:\n${r.stdout}`);
});

test('a slice with no frozen tests is never suggested', async () => {
  const { suggestTasks } = await bench();
  const { root } = fixture();
  const r = runCli(['bench', 'pick'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  const listed = taskLines(r.stdout);
  assert.ok(listed.length > 0, r.stdout);
  assert.ok(!listed.some((t) => t.slice === 'P1/S-04'), `P1/S-04 has no frozen tests and is suggested:\n${r.stdout}`);
  assert.ok(!suggestTasks(root, loadConfig(root)).some((t) => t.slice === 'P1/S-04'), 'suggestTasks suggests P1/S-04');

  // A merged slice whose state lists no frozen tests: removing them from P1/S-03 drops it too.
  const file = path.join(root, ...stateRel(3).split('/'));
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, `${JSON.stringify({ ...state, frozenTests: [] }, null, 2)}\n`);
  const again = taskLines(runCli(['bench', 'pick'], { cwd: root }).stdout);
  assert.ok(again.length > 0);
  assert.ok(!again.some((t) => t.slice === 'P1/S-03'), 'P1/S-03 with no frozen tests is still suggested');
});

test('pick writes no task list until a person confirms it', () => {
  const { root } = fixture();
  const before = snapshot(root);
  const r = runCli(['bench', 'pick'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  const listed = taskLines(r.stdout);
  assert.ok(listed.length > 0, r.stdout);
  assert.deepEqual(snapshot(root), before, 'bench pick changed a file');
  assert.ok(!fs.existsSync(path.join(root, ...TASKS_JSON.split('/'))), `${TASKS_JSON} exists before --confirm`);
  // It says how to confirm the list.
  assert.match(r.stdout + r.stderr, /--confirm/, 'bench pick does not name --confirm');

  // --confirm writes the listed tasks, and only that file.
  const c = runCli(['bench', 'pick', '--confirm'], { cwd: root });
  assert.equal(c.code, 0, c.stderr);
  const after = snapshot(root);
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]);
  assert.deepEqual(changed, [TASKS_JSON], 'bench pick --confirm changed these files');
  const written = JSON.parse(after[TASKS_JSON]);
  assert.ok(Array.isArray(written.tasks), `${TASKS_JSON} has no tasks array`);
  assert.deepEqual(written.tasks.map((t) => t.id).sort(), listed.map((t) => t.id).sort(), `${TASKS_JSON} holds other tasks than the list`);
  for (const t of written.tasks) {
    const line = listed.find((l) => l.id === t.id);
    assert.deepEqual({ agent: t.agent, slice: t.slice, lane: t.lane }, { agent: line.agent, slice: line.slice, lane: line.lane }, t.id);
  }
});

test('a reviewer task plants one defect from the fixed list and records it', async () => {
  const { suggestTasks, DEFECTS } = await bench();
  assert.deepEqual([...DEFECTS].sort(), ['negated-condition', 'off-by-one', 'removed-check', 'swallowed-error']);
  const { root } = fixture();
  const cfg = loadConfig(root);
  const tasks = suggestTasks(root, cfg);

  for (const task of tasks) {
    if (!PLANTED.includes(task.agent)) {
      assert.ok(task.defect == null, `${task.id}: a ${task.agent} task has a planted defect`);
      continue;
    }
    // The change the agent judges: the merged change, with one defect planted or none, recorded.
    assert.ok(task.change && typeof task.change === 'object', `${task.id} has no change to judge`);
    assert.ok('defect' in task, `${task.id} records no defect, not even none`);
    assert.ok(task.seed !== undefined && task.seed !== null, `${task.id} records no seed`);
    const differ = Object.keys({ ...task.reference, ...task.change }).filter((rel) => norm(task.change[rel] ?? '') !== norm(task.reference[rel] ?? ''));
    if (task.defect === null) {
      assert.deepEqual(differ, [], `${task.id}: none planted, but its change differs from the reference`);
    } else {
      assert.ok(DEFECTS.includes(task.defect.kind), `${task.id}: ${task.defect.kind} is not of the fixed list`);
      assert.deepEqual(differ, [task.defect.file], `${task.id}: the planted change differs from the reference in other files`);
    }
  }

  // A reviewer task with a defect planted, and a reviewer or auditor task with none, to count false alarms.
  const reviewers = tasks.filter((t) => t.agent === 'reviewer');
  assert.ok(reviewers.some((t) => t.defect && DEFECTS.includes(t.defect.kind)), 'no reviewer task has a planted defect');
  assert.ok(tasks.some((t) => ['reviewer', 'auditor'].includes(t.agent) && t.defect === null), 'no reviewer or auditor task has none planted');

  // The seed recorded with the task chooses the defect: the same project gives the same tasks.
  const again = suggestTasks(root, cfg);
  const pick = (list) => list.map((t) => ({ id: t.id, defect: t.defect ?? null, seed: t.seed ?? null })).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(pick(again), pick(tasks));
});

test('a fixer task replays a past verdict with a blocker', async () => {
  const { suggestTasks } = await bench();
  const { root, blocked } = fixture();
  const tasks = suggestTasks(root, loadConfig(root));
  const fixers = tasks.filter((t) => t.agent === 'fixer');
  assert.ok(fixers.length > 0, 'no fixer task');
  // Only P1/S-01 has a verdict with a blocker.
  assert.deepEqual([...new Set(fixers.map((t) => t.slice))], ['P1/S-01'], 'a fixer task from a slice with no blocker');
  const task = fixers[0];
  assert.equal(task.verdict?.path, VERDICT_REL, 'the fixer task does not name the verdict with the blocker');
  assert.equal(task.verdict?.headSha, blocked, 'the fixer task names another head than the verdict\'s');
  // The verdict and the files at that point: src/a.js as the blocked change had it.
  assert.equal(norm(task.files['src/a.js']), norm(BUGGY), 'the fixer task does not hold src/a.js at the verdict');
  assert.equal(norm(task.files[VERDICT_REL] ?? task.verdict.text), norm(fs.readFileSync(path.join(root, ...VERDICT_REL.split('/')), 'utf8')), 'the fixer task does not hold the verdict');
});

test('a new project with no merged slice gets the built-in pack', () => {
  const root = project();
  const PACK = path.join(KIT, 'templates', 'bench', 'pack');
  assert.ok(fs.existsSync(PACK), 'templates/bench/pack/ is missing');

  const before = snapshot(root);
  const r = runCli(['bench', 'pick'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /built-in pack/, `bench pick does not say it suggests the built-in pack:\n${r.stdout}`);
  const listed = taskLines(r.stdout);
  assert.ok(listed.length > 0, `the built-in pack lists no task:\n${r.stdout}`);

  // The pack is made from examples/backend: each task is of a slice of that example.
  const exampleSlices = fs.readdirSync(path.join(KIT, 'examples', 'backend', 'docs', 'phases'), { recursive: true })
    .filter((f) => /S-\d+[^/\\]*\.md$/.test(f))
    .map((f) => fs.readFileSync(path.join(KIT, 'examples', 'backend', 'docs', 'phases', f), 'utf8').match(/^slice:\s*(\S+)/m)?.[1])
    .filter(Boolean);
  assert.ok(exampleSlices.length > 0, 'examples/backend has no slice');
  for (const t of listed) assert.ok(exampleSlices.includes(t.slice), `${t.id} is of ${t.slice}, not a slice of examples/backend`);
  assert.ok(new Set(listed.map((t) => t.agent)).has('developer'), `the pack has no developer task:\n${r.stdout}`);
  assert.deepEqual(snapshot(root), before, 'bench pick changed a file');
});

test('a swallowed error planted in a catch body with a nested block leaves the file parsing', async () => {
  const { plantDefect } = await bench();
  const src = [
    'export function f(x) {',
    '  try {',
    '    return g(x);',
    '  } catch (err) {',
    '    if (err.code === "E") {',
    '      log(err);',
    '    }',
    '    throw err;',
    '  }',
    '}',
    '',
  ].join('\n');
  const planted = plantDefect({ 'src/f.js': src }, 0, { kinds: ['swallowed-error'] });
  assert.ok(planted, 'no swallowed error planted');
  assert.equal(planted.defect.kind, 'swallowed-error');
  const out = planted.change['src/f.js'];
  assert.doesNotThrow(() => new Function(out.replace(/^export /m, '')), `the planted file does not parse:\n${out}`);
  assert.doesNotMatch(out, /throw err|log\(err\)/, `the catch body was not emptied:\n${out}`);
});

test('an off-by-one is never planted in a string literal', async () => {
  const { plantDefect } = await bench();
  const only = 'export const msg = "a < b";\n';
  assert.equal(plantDefect({ 'src/m.js': only }, 0, { kinds: ['off-by-one'] }), null, 'an off-by-one was planted in a string literal');
  const mixed = 'export const ok = (a, b) => ["a < b", a < b];\n';
  const planted = plantDefect({ 'src/m.js': mixed }, 0, { kinds: ['off-by-one'] });
  assert.equal(planted.change['src/m.js'], 'export const ok = (a, b) => ["a < b", a <= b];\n');
});

// A planted file as node --check reads it: true when it parses as a module.
function parsesAsModule(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-pick-parse-'));
  try {
    const file = path.join(dir, 'planted.mjs');
    fs.writeFileSync(file, text);
    execFileSync(process.execPath, ['--check', file], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a swallowed error is planted past a brace in a comment inside the catch body', async () => {
  const { plantDefect } = await bench();
  const src = [
    'export function f(x) {',
    '  try {',
    '    return g(x);',
    '  } catch (err) {',
    '    // a retry would go here { later',
    '    log(err);',
    '    throw err;',
    '  }',
    '  return 0;',
    '}',
    '',
  ].join('\n');
  const planted = plantDefect({ 'src/f.js': src }, 0, { kinds: ['swallowed-error'] });
  assert.ok(planted, 'no swallowed error planted');
  const out = planted.change['src/f.js'];
  assert.ok(parsesAsModule(out), `the planted file does not parse:\n${out}`);
  assert.equal(out, ['export function f(x) {', '  try {', '    return g(x);', '  } catch (err) {', '  }', '  return 0;', '}', ''].join('\n'));
});

test('an off-by-one is never planted in a trailing line comment', async () => {
  const { plantDefect } = await bench();
  const src = 'export const add = (a, b) => a + b; // a < b holds here\nexport const lt = (a, b) => a < b;\n';
  const planted = plantDefect({ 'src/m.js': src }, 0, { kinds: ['off-by-one'] });
  assert.ok(planted, 'no off-by-one planted');
  const out = planted.change['src/m.js'];
  assert.ok(parsesAsModule(out), `the planted file does not parse:\n${out}`);
  assert.equal(planted.defect.line, 2);
  assert.equal(out, 'export const add = (a, b) => a + b; // a < b holds here\nexport const lt = (a, b) => a <= b;\n');
});

test('a negated condition on a one-line if block with an else if negates only the first condition', async () => {
  const { plantDefect } = await bench();
  const src = 'export function sign(x) {\n  if (x > 0) { return 1; } else if (x < 0) { return -1; }\n  return 0;\n}\n';
  const planted = plantDefect({ 'src/s.js': src }, 0, { kinds: ['negated-condition'] });
  assert.ok(planted, 'no negated condition planted');
  const out = planted.change['src/s.js'];
  assert.ok(parsesAsModule(out), `the planted file does not parse:\n${out}`);
  assert.equal(out, 'export function sign(x) {\n  if (!(x > 0)) { return 1; } else if (x < 0) { return -1; }\n  return 0;\n}\n');
});

test('an off-by-one is never planted in a block comment line or a template literal spanning lines', async () => {
  const { plantDefect } = await bench();
  const comment = '/*\n the range a < b is open\n */\nexport const lt = (a, b) => a < b;\n';
  const inComment = plantDefect({ 'src/c.js': comment }, 0, { kinds: ['off-by-one'] });
  assert.ok(inComment, 'no off-by-one planted');
  assert.ok(parsesAsModule(inComment.change['src/c.js']), `the planted file does not parse:\n${inComment.change['src/c.js']}`);
  assert.equal(inComment.defect.line, 4);
  assert.equal(inComment.change['src/c.js'], '/*\n the range a < b is open\n */\nexport const lt = (a, b) => a <= b;\n');

  const template = 'export const msg = `first\nx < y\nlast`;\nexport const lt = (a, b) => a < b;\n';
  const inTemplate = plantDefect({ 'src/t.js': template }, 0, { kinds: ['off-by-one'] });
  assert.ok(inTemplate, 'no off-by-one planted');
  assert.ok(parsesAsModule(inTemplate.change['src/t.js']), `the planted file does not parse:\n${inTemplate.change['src/t.js']}`);
  assert.equal(inTemplate.defect.line, 4);
  assert.equal(inTemplate.change['src/t.js'], 'export const msg = `first\nx < y\nlast`;\nexport const lt = (a, b) => a <= b;\n');
});

// P9/S-71 (REQ-6.2, D-123, issue #242): the swallowed-error planter skips a catch whose body holds
// only comment lines or blank lines, as it skips an empty catch, and plants in the next catch that
// holds code; a planted swallowed error differs from the reference in code, not only in comments.

// The code of a file with comments, string contents and whitespace taken out.
const codeOnly = (maskCode, text) => maskCode(text).replace(/\s+/g, '');

test('a catch whose body holds only a comment gets no swallowed error and the next catch with code gets it', async () => {
  const { plantDefect, maskCode } = await bench();
  const commentOnly = [
    'export function f(x) {',
    '  try {',
    '    return g(x);',
    '  } catch (err) {',
    '    // ignored: g fails on a cold cache',
    '',
    '  }',
    '  return 0;',
    '}',
    '',
  ];
  const alone = plantDefect({ 'src/f.js': commentOnly.join('\n') }, 0, { kinds: ['swallowed-error'] });
  assert.equal(alone, null, `a swallowed error was planted in a comment-only catch:\n${alone && alone.change['src/f.js']}`);

  const src = [
    ...commentOnly.slice(0, -2),
    '  try {',
    '    return h(x);',
    '  } catch (err) {',
    '    log(err);',
    '    throw err;',
    '  }',
    '}',
    '',
  ].join('\n');
  const planted = plantDefect({ 'src/f.js': src }, 0, { kinds: ['swallowed-error'] });
  assert.ok(planted, 'no swallowed error planted in the catch that holds code');
  assert.equal(planted.defect.kind, 'swallowed-error');
  assert.equal(planted.defect.line, 10);
  const out = planted.change['src/f.js'];
  assert.ok(parsesAsModule(out), `the planted file does not parse:\n${out}`);
  assert.match(out, /\/\/ ignored: g fails on a cold cache/, `the comment-only catch was changed:\n${out}`);
  assert.doesNotMatch(out, /log\(err\)|throw err/, `the catch that holds code was not emptied:\n${out}`);
  assert.notEqual(codeOnly(maskCode, out), codeOnly(maskCode, src), `the planted file differs only in comments:\n${out}`);
});

test('a swallowed error removes the code of a catch that holds a comment and a statement', async () => {
  const { plantDefect, maskCode } = await bench();
  const src = [
    'export function f(x) {',
    '  try {',
    '    return g(x);',
    '  } catch (err) {',
    '    // the caller reads the code',
    '    throw new Error(`f failed: ${err.message}`);',
    '  }',
    '}',
    '',
  ].join('\n');
  const planted = plantDefect({ 'src/f.js': src }, 0, { kinds: ['swallowed-error'] });
  assert.ok(planted, 'no swallowed error planted');
  assert.equal(planted.defect.kind, 'swallowed-error');
  assert.equal(planted.defect.line, 4);
  const out = planted.change['src/f.js'];
  assert.ok(parsesAsModule(out), `the planted file does not parse:\n${out}`);
  assert.doesNotMatch(out, /throw new Error/, `the statement in the catch was kept:\n${out}`);
  assert.notEqual(codeOnly(maskCode, out), codeOnly(maskCode, src), `the planted file differs only in comments:\n${out}`);
});
