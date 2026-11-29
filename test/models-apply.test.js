// P9/S-64 (REQ-6.7, D-109, D-115, D-130): `.slicekit/config.json` holds a `models` map from a role to
// a model ID. `slicekit models apply` writes each agent's `model:` from the map (`inherit` for a role
// with no entry) and, for a main-session role, the `model:` of its `.claude/commands/slicekit-<role>.md`
// front matter; `slicekit update` keeps the value, because it renders from the map.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../src/config.js';
import { runCli } from './helpers/run-cli.js';

const AGENTS = ['auditor', 'designer', 'developer', 'fixer', 'ops', 'reviewer'];
const MAIN = ['brief', 'intake', 'specify', 'plan', 'next'];
const MODEL = 'claude-opus-4-1';
const OTHER = 'claude-sonnet-4-5';
const CONFIG = '.slicekit/config.json';

const agentFile = (role) => `.claude/agents/${role}.md`;
const commandFile = (role) => `.claude/commands/slicekit-${role}.md`;

// A fullstack project slicekit init has rendered (the shape with all six agents), in a fresh temp folder.
function project() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-models-')));
  const r = runCli(['init', '--shape', 'fullstack', '--name', 'demo'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  return root;
}

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

function setModels(root, models) {
  const file = path.join(root, CONFIG);
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.models = models;
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
}

// The lines of a file's front matter, between its opening and closing `---`; [] when it has none.
function frontMatter(text) {
  const lines = text.split('\n');
  if (lines[0] !== '---') return [];
  const end = lines.indexOf('---', 1);
  return end < 0 ? [] : lines.slice(1, end);
}

// The value of `model:` in a file's front matter, or null when it has no such line.
function modelOf(root, rel) {
  const line = frontMatter(read(root, rel)).find((l) => /^model:/.test(l));
  return line === undefined ? null : line.slice('model:'.length).trim();
}

// Every file under root, as a map from its path (with /) to its content.
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(root, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return out;
}

const changedFiles = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]).sort();

const outLines = (stdout) => stdout.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);

test("apply writes each mapped agent's model and leaves the rest inherit", () => {
  const root = project();
  for (const role of AGENTS) assert.equal(modelOf(root, agentFile(role)), 'inherit', `${agentFile(role)} after init`);

  setModels(root, { reviewer: MODEL, developer: OTHER });
  const before = snapshot(root);
  const r = runCli(['models', 'apply'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);

  assert.equal(modelOf(root, agentFile('reviewer')), MODEL);
  assert.equal(modelOf(root, agentFile('developer')), OTHER);
  for (const role of AGENTS.filter((x) => !['reviewer', 'developer'].includes(x))) {
    assert.equal(modelOf(root, agentFile(role)), 'inherit', `${agentFile(role)} has no entry and keeps inherit`);
  }

  // One line per file whose model changed, as `<file> <old> -> <new>`.
  const lines = outLines(r.stdout);
  assert.deepEqual(
    lines.slice().sort(),
    [`${agentFile('developer')} inherit -> ${OTHER}`, `${agentFile('reviewer')} inherit -> ${MODEL}`].sort(),
    r.stdout,
  );

  // It changes the two agent files, and at most their reference copies under .slicekit/rendered/.
  const changed = changedFiles(before, snapshot(root));
  const named = [agentFile('developer'), agentFile('reviewer')];
  for (const file of named) assert.ok(changed.includes(file), `${file} was not written: ${changed.join(', ')}`);
  const other = changed.filter((f) => !named.includes(f) && !(f.startsWith('.slicekit/rendered/') && named.some((n) => f.endsWith(`/${n}`))));
  assert.deepEqual(other, [], 'models apply changed these other files');
});

test('update keeps the model the map names', () => {
  const root = project();
  setModels(root, { reviewer: MODEL });
  const applied = runCli(['models', 'apply'], { cwd: root });
  assert.equal(applied.code, 0, applied.stderr);

  // The applied file is no drift, and update writes the map's value again, not inherit.
  const check = runCli(['update', '--check'], { cwd: root });
  assert.equal(check.code, 0, check.stdout + check.stderr);
  const updated = runCli(['update', '--yes'], { cwd: root });
  assert.equal(updated.code, 0, updated.stderr);
  assert.equal(modelOf(root, agentFile('reviewer')), MODEL);
  assert.equal(modelOf(root, agentFile('fixer')), 'inherit');

  // update renders from the map: an entry added to the map reaches the agent file on update alone.
  setModels(root, { reviewer: MODEL, fixer: OTHER });
  const again = runCli(['update', '--yes'], { cwd: root });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(modelOf(root, agentFile('reviewer')), MODEL);
  assert.equal(modelOf(root, agentFile('fixer')), OTHER);
  assert.equal(runCli(['update', '--check'], { cwd: root }).code, 0);
});

test("a main-session role's model lands in its command file", () => {
  const root = project();
  for (const role of MAIN) assert.equal(modelOf(root, commandFile(role)), null, `${commandFile(role)} after init has a model: line`);

  setModels(root, { brief: MODEL, plan: OTHER });
  const r = runCli(['models', 'apply'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);

  assert.equal(modelOf(root, commandFile('brief')), MODEL);
  assert.equal(modelOf(root, commandFile('plan')), OTHER);
  // A command the map names none for has no model: line, and runs on the session's model.
  for (const role of MAIN.filter((x) => !['brief', 'plan'].includes(x))) {
    assert.equal(modelOf(root, commandFile(role)), null, `${commandFile(role)} has a model: line with no entry`);
  }
  assert.equal(modelOf(root, '.claude/commands/slicekit.md'), null, '/slicekit itself has a model: line');
  // The command's description and arguments stay in its front matter.
  const fm = frontMatter(read(root, commandFile('brief')));
  assert.ok(fm.some((l) => l.startsWith('description:')), fm.join('\n'));
  assert.ok(fm.some((l) => l.startsWith('argument-hint:')), fm.join('\n'));
  // The agents the map names none for keep inherit.
  for (const role of AGENTS) assert.equal(modelOf(root, agentFile(role)), 'inherit');

  // update keeps it, and removing the entry removes the line.
  assert.equal(runCli(['update', '--check'], { cwd: root }).code, 0);
  setModels(root, { plan: OTHER });
  assert.equal(runCli(['models', 'apply'], { cwd: root }).code, 0);
  assert.equal(modelOf(root, commandFile('brief')), null);
  assert.equal(modelOf(root, commandFile('plan')), OTHER);

  // docs/adapters.md says which model each form of a command runs on and cites Claude Code's page.
  const adapters = fs
    .readFileSync(fileURLToPath(new URL('../docs/adapters.md', import.meta.url)), 'utf8')
    .replace(/\s+/g, ' ');
  assert.match(adapters, /`\/slicekit-<command>`[^.]*model/, 'docs/adapters.md does not say /slicekit-<command> runs on the map\'s model');
  assert.match(adapters, /`\/slicekit <command>`[^.]*session's model/, "docs/adapters.md does not say /slicekit <command> runs on the session's model");
  assert.match(adapters, /https:\/\/(docs|code)\.claude\.com\/[^\s)]*(slash-commands|skills)[^\s)]*/, 'docs/adapters.md cites no Claude Code page on a command\'s front matter');
});

test('a model for an unknown role is refused naming the role', () => {
  const base = JSON.parse(read(project(), CONFIG));
  assert.deepEqual(validateConfig({ ...base, models: Object.fromEntries([...AGENTS, ...MAIN].map((r) => [r, MODEL])) }), []);
  assert.deepEqual(validateConfig({ ...base, models: {} }), []);

  const unknown = validateConfig({ ...base, models: { reviewer: MODEL, auditer: MODEL } });
  assert.equal(unknown.length, 1, unknown.join('\n'));
  assert.match(unknown[0], /^models\.auditer: /);
  for (const bad of ['', 5, null, ['x']]) {
    const errors = validateConfig({ ...base, models: { fixer: bad } });
    assert.equal(errors.length, 1, `${JSON.stringify(bad)}: ${errors.join('\n')}`);
    assert.match(errors[0], /^models\.fixer: .*non-empty string/);
  }
  assert.ok(validateConfig({ ...base, models: 'opus' }).some((e) => /^models: /.test(e)));

  // The command refuses the config, names the key, and writes no file.
  const root = project();
  setModels(root, { reviewer: MODEL, auditer: MODEL });
  const before = snapshot(root);
  const r = runCli(['models', 'apply'], { cwd: root });
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /models\.auditer/);
  assert.deepEqual(changedFiles(before, snapshot(root)), []);
  assert.equal(modelOf(root, agentFile('reviewer')), 'inherit');
});

test('apply with an unchanged map prints no change and changes no file', () => {
  const root = project();
  // No map at all: every agent already has inherit.
  let before = snapshot(root);
  let r = runCli(['models', 'apply'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(outLines(r.stdout), ['no change']);
  assert.deepEqual(changedFiles(before, snapshot(root)), []);

  // The same map a second time.
  setModels(root, { reviewer: MODEL, brief: OTHER });
  assert.equal(runCli(['models', 'apply'], { cwd: root }).code, 0);
  before = snapshot(root);
  r = runCli(['models', 'apply'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(outLines(r.stdout), ['no change']);
  assert.deepEqual(changedFiles(before, snapshot(root)), []);
});

test("a mapped role whose file the shape does not render is named and exits 1", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-models-')));
  const init = runCli(['init', '--shape', 'backend', '--name', 'demo'], { cwd: root });
  assert.equal(init.code, 0, init.stderr);
  assert.ok(!fs.existsSync(path.join(root, agentFile('designer'))), 'a backend project renders designer.md');

  setModels(root, { designer: MODEL, reviewer: OTHER });
  const r = runCli(['models', 'apply'], { cwd: root });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /models\.designer: .*\.claude\/agents\/designer\.md/);
  // The other mapped files are written as usual.
  assert.deepEqual(outLines(r.stdout), [`${agentFile('reviewer')} inherit -> ${OTHER}`]);
  assert.equal(modelOf(root, agentFile('reviewer')), OTHER);
  assert.ok(!fs.existsSync(path.join(root, agentFile('designer'))), 'models apply wrote designer.md');
});
